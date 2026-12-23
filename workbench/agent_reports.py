"""Build one account-scoped, in-memory ZIP of individual Arabic reports."""
import json
import re
from concurrent.futures import ThreadPoolExecutor
from http.client import HTTPSConnection, HTTPException
from io import BytesIO
from pathlib import Path
from time import monotonic
from urllib.parse import urlsplit
from zipfile import ZIP_DEFLATED, ZipFile

from PIL import Image, ImageOps

from .agent_pdf import agent_pdf, attachment_urls
from .grading import REVIEWS, confirmed_status, review_statuses
from .period_records import MANUAL_MODULES

CONFIG = Path(__file__).resolve().parents[1] / 'config'
TRANSLATIONS = CONFIG / 'translations/ar.json'
MEDIA = CONFIG / 'report_media.json'


def translations():
    try:
        values = json.loads(TRANSLATIONS.read_text(encoding='utf-8'))
    except (OSError, ValueError) as error:
        raise ValueError('请检查 config/translations/ar.json 文件和 JSON 格式') from error
    if not isinstance(values, dict):
        raise ValueError('config/translations/ar.json 必须是中文词条与阿语翻译的对应表')

    def translate(key, **numbers):
        value = values.get(key)
        if (not isinstance(value, str) or not re.search(r'[ء-ي]', value)
                or re.search(r'[一-鿿]', value)):
            raise ValueError(f'请在 config/translations/ar.json 补充「{key}」的阿语翻译')
        for name, number in numbers.items():
            token = '{' + name + '}'
            if token not in value:
                raise ValueError(f'阿语翻译「{key}」缺少 {token}')
            value = value.replace(token, f'{number:g}')
        return value.strip()

    return translate


def thumbnail(url, hosts):
    # Only contact explicitly configured HTTPS image hosts. Do not follow redirects.
    try:
        parsed = urlsplit(url)
        if parsed.scheme != 'https' or parsed.netloc not in hosts or not parsed.path.lower().endswith(
                ('.jpg', '.jpeg', '.png', '.webp')):
            return None
        conn = HTTPSConnection(parsed.netloc, timeout=3)
        try:
            conn.request('GET', parsed.path + ('?' + parsed.query if parsed.query else ''))
            response = conn.getresponse()
            if response.status != 200:
                return None
            raw = response.read(4_000_001)
        finally:
            conn.close()
        if len(raw) > 4_000_000:
            return None
        with Image.open(BytesIO(raw), formats=['JPEG', 'PNG', 'WEBP']) as image:
            if image.width * image.height > 12_000_000:
                return None
            image.thumbnail((420, 320))
            output = BytesIO()
            ImageOps.exif_transpose(image).convert('RGB').save(output, 'JPEG', quality=82)
            return output.getvalue()
    except (OSError, HTTPException, ValueError, Image.DecompressionBombError, SyntaxError):
        return None


def error_images(reports):
    urls = {url for report in reports for item in report['错误明细'] if item['module'] != '反馈质量'
            for url in attachment_urls(item['text'])}
    if not urls:
        return {}
    try:
        hosts = json.loads(MEDIA.read_text(encoding='utf-8'))['图片域名']
        if not isinstance(hosts, list):
            raise ValueError
    except (OSError, ValueError, TypeError, KeyError) as error:
        raise ValueError('请检查 config/report_media.json 的图片域名列表') from error
    deadline = monotonic() + 12

    def fetch(url):
        return url, thumbnail(url, hosts) if monotonic() < deadline else None

    with ThreadPoolExecutor(max_workers=6) as pool:
        return dict(pool.map(fetch, sorted(urls)))


def individual_reports(snapshot, grades, scope, tr):
    if scope not in ('errors', 'all'):
        raise ValueError('请选择仅错误或全部已确认明细')
    source = snapshot.source
    reviews = snapshot.grade_inputs().reviews
    notes = {module: json.loads(snapshot.state.get(f'scores-{snapshot.period_id}{module}', '{}'))
             for module in MANUAL_MODULES}
    reports = {}
    for row in grades['rows']:
        owner = row['id']
        reports[owner] = {
            'row': row, 'stats': source['stats'].get(owner, {}), 'checked': 0,
            'notes': [(module, fields[owner + '-note']) for module, fields in notes.items()
                      if fields.get(owner + '-note', '').strip()],
            '错误明细': [], '正确明细': [], '历史未计分': [],
        }
    for module in REVIEWS:
        good, bad = review_statuses(module)
        saved = reviews.get(module, {})
        for index, record in enumerate(source['queues'].get(module, [])):
            decision = saved.get(index, {})
            status = confirmed_status(decision)
            if not status:
                continue
            report = reports.get(record.get('owner'))
            if report is None:
                raise ValueError('抽检记录无法匹配成绩表中的客服，请先核对归属')
            report['checked'] += 1
            if scope == 'errors' and status != bad:
                continue
            group = '错误明细' if status == bad else '正确明细' if status == good else '历史未计分'
            result = record.get('result', '')
            if module != '反馈质量' and result.strip():
                result = result.strip()
                if not re.search(r'[ء-ي]', result) or re.search(r'[一-鿿]', result):
                    result = tr(result)
            report[group].append(dict(module=module, number=record.get('id') or f'#{index + 1}',
                                      time=record.get('time'), text=record.get('text') or '', result=result,
                                      end=record.get('end') if module == '封禁处理' else None,
                                      comment=decision.get('comment')))
    return list(reports.values())


def agent_archive(period, snapshot, grades, limits, scope):
    tr = translations()
    reports = individual_reports(snapshot, grades, scope, tr)
    if not reports or len(reports) != len(period['agents']) or (
            {r['row']['id'] for r in reports} != {agent for agent, _ in period['agents']}):
        raise ValueError('成绩表和周期名单不一致，请核对客服归属')
    images = error_images(reports)
    timeout = snapshot.source.get('rules', {}).get('timeout_minutes', 360)
    output = BytesIO()
    used = set()
    with ZipFile(output, 'w', ZIP_DEFLATED) as archive:
        for report in reports:
            name = re.sub(r'[\\/:*?"<>|\x00-\x1f\u202a-\u202e]', '_', report['row']['name']).strip('. ')[:60] or 'agent'
            filename = f"{name}_{period['start'][:7]}.pdf"
            suffix = 2
            while filename.casefold() in used:
                filename = f"{name}_{suffix}_{period['start'][:7]}.pdf"
                suffix += 1
            used.add(filename.casefold())
            pdf = agent_pdf(period, report, grades['columns'], grades['maximum'], limits, timeout, tr, images)
            archive.writestr(filename, pdf)
    output.seek(0)
    return output

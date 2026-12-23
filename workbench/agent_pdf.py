"""A4 right-to-left layout for a single employee, with logical-line wrapping."""
import os
import re
from functools import lru_cache
from io import BytesIO
from pathlib import Path

from arabic_reshaper import ArabicReshaper
from bidi import get_display
from reportlab.lib.colors import HexColor
from reportlab.lib.pagesizes import A4
from reportlab.lib.utils import ImageReader
from reportlab.pdfbase import pdfmetrics
from reportlab.pdfbase.ttfonts import TTFont, TTFError
from reportlab.pdfgen.canvas import Canvas

from .grade_report import report_font
from .grading import maximum, speed_rule

W, H = A4
LEFT, RIGHT, BOTTOM = 36, W - 36, H - 52
INK, TEAL, MUTED, LINE = '#173444', '#086D63', '#516878', '#D8E4E6'
RED, PAPER = '#A3312A', '#F2F7F7'
URL = re.compile(r"""https?://[^\s<>"'，]+""", re.I)
RESHAPER = ArabicReshaper(configuration={'delete_harakat': False, 'shift_harakat_position': True})


def attachment_urls(text):
    return URL.findall(text)


@lru_cache(maxsize=1)
def arabic_fonts():
    directory = Path('/System/Library/Fonts/Supplemental')
    fonts = []
    for weight, name in [('Regular', 'Arial'), ('Bold', 'Arial Bold')]:
        configured = os.getenv('REPORT_AR_FONT' if weight == 'Regular' else 'REPORT_AR_BOLD_FONT')
        paths = [configured] if configured else [
            directory / (name + '.ttf'),
            '/usr/share/fonts/truetype/dejavu/DejaVuSans' + ('-Bold' if weight == 'Bold' else '') + '.ttf',
            'C:/Windows/Fonts/' + ('arialbd.ttf' if weight == 'Bold' else 'arial.ttf'),
        ]
        for path in paths:
            if not Path(path).is_file():
                continue
            try:
                font = TTFont('ReportArabic' + weight, str(path))
            except (TTFError, OSError):
                continue
            if ord('ﺍ') in font.face.charToGlyph:
                pdfmetrics.registerFont(font)
                fonts.append(font.fontName)
                break
        else:
            if fonts and not configured:
                fonts.append(fonts[0])
            else:
                raise ValueError('未找到支持阿语的 TrueType 字体，请检查 REPORT_AR_FONT 和 REPORT_AR_BOLD_FONT')
    return tuple(fonts)


def visual(text):
    if not re.search(r'[\u0600-\u06ff]', text):
        return text
    return get_display(RESHAPER.reshape(text))


def text_font(text, bold=False):
    return report_font() if re.search(r'[一-鿿]', text) else arabic_fonts()[bold]


def lines(text, size, width):
    # Break before applying bidi so an Arabic paragraph reads top to bottom.
    for part in str(text).splitlines():
        current = ''
        font = text_font(part)
        for word in part.split():
            candidate = (current + ' ' + word).strip()
            if pdfmetrics.stringWidth(candidate, font, size) <= width:
                current = candidate
                continue
            if current:
                yield current
            current = ''
            for char in word:
                if pdfmetrics.stringWidth(current + char, font, size) > width:
                    yield current
                    current = ''
                current += char
        if current:
            yield current


class Report:
    def __init__(self, period, report, tr):
        self.tr = tr
        self.report = report
        self.name = report['row']['name']
        self.dates = f"{period['start']}   –   {period['end']}"
        self.status = tr('定稿' if period['status'] == '已完成' else '草稿')
        self.version = f"{tr('版本')} {period.get('version', 1)}"
        self.output = BytesIO()
        self.canvas = Canvas(self.output, pagesize=A4)
        self.canvas.setTitle(f"{tr('月度绩效考核报告')} - {self.name}")
        self.page()

    def box(self, x, y, width, height, color):
        self.canvas.setFillColor(HexColor(color))
        self.canvas.rect(x, H-y-height, width, height, fill=1, stroke=0)

    def text(self, x, y, value, size=11, color=INK, bold=False, width=0, align='right'):
        value = str(value)
        font = text_font(value, bold)
        value = visual(value)
        if width:
            size = min(size, size * width / max(1, pdfmetrics.stringWidth(value, font, size)))
        self.canvas.setFillColor(HexColor(color))
        self.canvas.setFont(font, size)
        draw = {'right': self.canvas.drawRightString, 'left': self.canvas.drawString,
                'center': self.canvas.drawCentredString}[align]
        draw(x, H-y, value)

    def page(self):
        if hasattr(self, 'y'):
            self.canvas.showPage()
        self.box(LEFT, 25, RIGHT-LEFT, 2, TEAL)
        self.text(RIGHT, 51, self.tr('月度绩效考核报告'), 15, INK, True, 315)
        self.text(LEFT, 51, self.status, 11, TEAL, True, 115, 'left')
        self.text(RIGHT, 71, self.tr('客服姓名'), 10, MUTED, width=78)
        self.text(RIGHT-83, 71, self.name, 12, TEAL, True, 180)
        self.text(LEFT+237, 71, self.tr('考核周期'), 10, MUTED, width=95)
        self.text(LEFT, 71, self.dates, 10, MUTED, align='left')
        self.box(LEFT, H-39, RIGHT-LEFT, .6, LINE)
        self.text(RIGHT, H-22, self.version, 9, MUTED)
        self.text(LEFT, H-22, f"{self.tr('页码')} {self.canvas.getPageNumber()}", 9, MUTED, align='left')
        self.y = 89

    def heading(self, title, color=TEAL):
        self.box(RIGHT-3, self.y, 3, 17, color)
        self.text(RIGHT-11, self.y+13, title, 13, color, True, 490)
        self.y += 26

    def overview(self, columns, maximum_total, limits, timeout, old_rule):
        tr, row = self.tr, self.report['row']
        total = tr('待完成') if row['total'] is None else f"{row['total']:g} / {maximum_total:g}"
        self.box(LEFT, self.y, RIGHT-LEFT, 65, INK)
        for x, label, value in [(RIGHT-17, '总成绩', total), (316, '已确认抽检', self.report['checked']),
                                (136, '错误数', len(self.report['错误明细']))]:
            self.text(x, self.y+19, tr(label), 10, '#CAE1E1', width=145)
            self.text(x, self.y+49, value, 22, '#FFFFFF', True, 170)
        self.y += 79
        for x, key in [(RIGHT-12, '评分项目'), (264, '得分'), (119, '满分')]:
            self.text(x, self.y+15, tr(key), 10, MUTED, True, 110, 'right' if x > 300 else 'center')
        self.y += 24
        for i, (column, cell) in enumerate(zip(columns, row['cells'])):
            if i % 2 == 0:
                self.box(LEFT, self.y, RIGHT-LEFT, 26, PAPER)
            self.text(RIGHT-12, self.y+17, tr(column), 11, width=195)
            if cell.get('reason'):
                self.text(321, self.y+17, tr('主管补录'), 9, MUTED, width=65, align='left')
            score = '—' if cell['score'] is None else f"{cell['score']:g}"
            self.text(264, self.y+17, score, 11, TEAL, True, align='center')
            self.text(119, self.y+17, f'{maximum(limits, column):g}', 11, align='center')
            self.y += 26
        self.y += 18
        self.heading(tr('反馈速度'))
        stats = self.report['stats']
        valid, late, mean = stats.get('valid', 0), stats.get('late', 0), stats.get('mean')
        metrics = [('平均处理时间', f"{mean:g} {tr('分钟')}" if mean is not None else '—'),
                   ('有效反馈数量', valid), ('超时数量', late), ('超时率', f'{100*late/valid:.1f}%' if valid else '—')]
        self.box(LEFT, self.y, RIGHT-LEFT, 48, '#E7F4F1')
        for i, (label, value) in enumerate(metrics):
            x = RIGHT - (i+.5)*(RIGHT-LEFT)/4
            self.text(x, self.y+15, tr(label), 9.5, MUTED, width=120, align='center')
            self.text(x, self.y+35, value, 12, TEAL, True, 120, 'center')
        self.y += 58
        rule = speed_rule(limits)
        descriptions = [tr('按时率说明')] if old_rule else [
            tr('连续扣分说明', threshold=rule['满分时长'], interval=rule['扣分间隔'],
               points=rule['每次扣分'], floor=rule['最低分']), tr('超时说明', timeout=timeout)]
        for description in descriptions:
            for line in lines(description, 10, RIGHT-LEFT):
                if self.y + 16 > BOTTOM:
                    self.page()
                self.text(RIGHT, self.y+11, line, 10, MUTED, width=RIGHT-LEFT)
                self.y += 16
        self.y += 14
        if not self.report['错误明细']:
            if self.y + 30 > BOTTOM:
                self.page()
            message = tr('没有错误记录' if self.report['checked'] else '暂无已确认记录')
            self.text(RIGHT, self.y+11, message, 11, TEAL, width=RIGHT-LEFT)
            self.y += 30
        if self.report['notes']:
            if self.y + 48 > BOTTOM:
                self.page()
            self.heading(tr('主管备注'))
            for module, note in self.report['notes']:
                for i, line in enumerate(lines(note, 11, 370)):
                    if self.y + 22 > BOTTOM:
                        self.page()
                        self.heading(tr('主管备注'))
                        i = 0
                    if i == 0:
                        self.text(RIGHT, self.y+13, tr(module), 10, TEAL, True, 125)
                    self.text(RIGHT-140, self.y+13, line, 11, width=380)
                    self.y += 19
                self.y += 5

    def detail_header(self, group, item, continued=False):
        tr = self.tr
        label = tr(group) + '   /   ' + tr(item['module'])
        if continued:
            label += '   ·   ' + tr('续')
        self.heading(label, RED if group == '错误明细' else TEAL)

    def record(self, item, group, images, new_section):
        tr = self.tr
        compact = group != '错误明细'
        size, step = (9.5, 14) if compact else (11, 17)
        module = item['module']
        quality = module == '反馈质量'
        label = '玩家反馈' if quality else '审核内容' if module == '内容审核' else '举报内容'
        fields = [(label, item['text']), ('客服回复' if quality else '处理结果', item['result'])]
        if item['end']:
            fields.append(('封禁结束时间', item['end']))
        if item['comment']:
            fields.append(('主管备注', item['comment']))
        parts = []
        for key, value in fields:
            for piece in re.split('(' + URL.pattern + ')', value or '—', flags=re.I):
                if URL.fullmatch(piece):
                    thumb = images.get(piece) if not compact else None
                    parts.append((key, tr('打开附件'), piece, thumb, 94 if thumb else step))
                elif piece.strip():
                    parts.extend((key, line, None, None, step) for line in lines(piece, size, 382))
        meta = 21 if compact else 26
        required = meta + sum(part[-1] for part in parts) + 10
        if self.y + (26 if new_section else 0) + min(required, BOTTOM-115) > BOTTOM:
            self.page()
            new_section = True
        if new_section:
            self.detail_header(group, item)

        def metadata():
            self.box(LEFT, self.y, RIGHT-LEFT, meta-3, PAPER)
            self.text(RIGHT-8, self.y+meta-9, tr('记录编号'), 9, MUTED, width=78)
            self.text(RIGHT-94, self.y+meta-9, item['number'], 10, INK, True, 157)
            self.text(LEFT+222, self.y+meta-9, tr('反馈时间' if quality else '处理时间'), 9, MUTED, width=82)
            self.text(LEFT+8, self.y+meta-9, item['time'] or '—', 9, INK, width=129, align='left')
            self.y += meta

        metadata()
        last_key = None
        for key, line, url, thumb, height in parts:
            if self.y + height > BOTTOM:
                self.page()
                self.detail_header(group, item, True)
                metadata()
                last_key = None
            if key != last_key:
                self.text(RIGHT-8, self.y+size, tr(key), size-1, MUTED, True, 108)
                last_key = key
            x = RIGHT-130
            if thumb:
                self.canvas.drawImage(ImageReader(BytesIO(thumb)), x-120, H-self.y-78, 120, 76,
                                      preserveAspectRatio=True, anchor='e')
            self.text(x, self.y+height-4, line, size, TEAL if url or key == '主管备注' else INK, width=390)
            if url:
                self.canvas.linkURL(url, (x-120, H-self.y-height, x, H-self.y), relative=0)
            self.y += height
        self.y += 8 if compact else 15

    def details(self, images):
        for group in ('错误明细', '历史未计分', '正确明细'):
            items = self.report[group]
            if not items:
                continue
            self.page()
            last = None
            for item in items:
                self.record(item, group, images, item['module'] != last)
                last = item['module']


def agent_pdf(period, report, columns, maximum_total, limits, timeout, tr, images):
    pdf = Report(period, report, tr)
    old_rule = period['status'] == '已完成' and isinstance(limits['反馈速度'], (int, float))
    pdf.overview(columns, maximum_total, limits, timeout, old_rule)
    pdf.details(images)
    pdf.canvas.save()
    return pdf.output.getvalue()

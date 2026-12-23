"""Read the two supervisor exports and freeze a per-operator review sample."""
import csv
import io
import math
import random
import re
from collections import defaultdict
from datetime import datetime
from pathlib import Path

import openpyxl
import xlrd

from .assessment_config import load_rules


def dictionaries(rows, required, source):
    headers = [str(x or '').strip() for x in next(rows, ())]
    missing = required.difference(headers)
    if missing:
        raise ValueError(f'{source} 缺少列：' + '、'.join(sorted(missing)))
    used = required | {'ID', '反馈ID', '用户ID', '反馈标签', '封禁结束时间'}
    duplicates = [name for name in used if headers.count(name) > 1]
    if duplicates:
        raise ValueError(f'{source} 存在重复列：' + '、'.join(sorted(duplicates)))
    for number, values in enumerate(rows, start=2):
        if any(value not in (None, '') for value in values[len(headers):]):
            raise ValueError(f'{source} 第 {number} 行超出表头列数，请核对该行的分隔符和引号')
        if any(value not in (None, '') for value in values):
            row = dict.fromkeys(headers, '')
            for header, value in zip(headers, values):
                if isinstance(value, float) and value.is_integer():
                    value = int(value)
                row[header] = str(value).strip() if value is not None else ''
            yield number, row


def timestamp(value):
    try:
        return datetime.fromisoformat(value.replace('/', '-'))
    except ValueError:
        return None


def filename_range(filename):
    match = re.match(r'^(\d{8})_(\d{8})(?!\d)', Path(filename).name)
    if match:
        try:
            start, end = [datetime.strptime(d, '%Y%m%d').date().isoformat() for d in match.groups()]
        except ValueError:
            return None
        if start <= end:
            return start, end
    return None


def source_summary(filename):
    return dict(filename=Path(filename).name, start=None, end=None, total=0, matched=0,
                unmatched=0, outside=0, invalid=0, included=0, excluded=0, pool=0, sampled=0)


def include_record(source, owner, event, period):
    # Roster and date checks overlap. Count each excluded row only once in the net total.
    source['total'] += 1
    source['matched' if owner else 'unmatched'] += 1
    if event is None:
        source['invalid'] += 1
        return False
    day = event.date().isoformat()
    source['start'] = min(source['start'] or day, day)
    source['end'] = max(source['end'] or day, day)
    if period and not (period[0] <= day <= period[1]):
        source['outside'] += 1
        return False
    if not owner:
        return False
    source['included'] += 1
    return True


def source_errors(source, label):
    if not source['total']:
        return [f'{label} 没有可识别的记录，请检查文件内容和工作表名称']
    errors = []
    if not source['matched']:
        errors.append(f'{label} 的处理人 ID 均未匹配，请核对客服名单')
    if source['invalid'] == source['total']:
        errors.append(f'{label} 没有可识别的日期，请检查时间格式')
    elif source['invalid'] + source['outside'] == source['total']:
        errors.append(f'{label} 的有效日期全部在考核周期外，请核对月份')
    if not errors and not source['included']:
        errors.append(f'{label} 在考核周期内没有匹配名单的记录，请核对日期和客服名单')
    return errors


def xls_rows(sheet, datemode):
    for number in range(sheet.nrows):
        yield [xlrd.xldate_as_datetime(cell.value, datemode) if cell.ctype == xlrd.XL_CELL_DATE
               else cell.value for cell in sheet.row(number)]


def import_records(feedback, audit):
    rules, owners, names = load_rules()
    limit = rules['timeout_minutes']
    feedback_source = source_summary(feedback.filename)
    audit_source = source_summary(audit.filename)
    period = filename_range(feedback.filename)
    raw = feedback.read()
    try:
        data = raw.decode('utf-8-sig')
    except UnicodeDecodeError:
        data = raw.decode('gb18030')
    groups = defaultdict(list)
    speeds = defaultdict(list)
    late_tickets = defaultdict(list)
    ignored = 0
    rows = csv.reader(io.StringIO(data, newline=''))
    required = {'处理人ID', '用户自己填写的内容', '回复内容', '反馈时间', '处理时间'}
    for number, row in dictionaries(rows, required, '反馈 CSV'):
        owner = owners['feedback_id'].get(row['处理人ID'])
        received = timestamp(row['反馈时间'])
        if not include_record(feedback_source, owner, received, period):
            continue
        handled = timestamp(row['处理时间'])
        minutes = None
        if handled and bool(handled.tzinfo) == bool(received.tzinfo):
            minutes = (handled - received).total_seconds() / 60
        speeds[owner].append(minutes)
        if minutes is not None and minutes > limit:
            late_tickets[owner].append(dict(
                id=row.get('反馈ID', ''), player_id=row.get('用户ID', ''), received=row['反馈时间'], handled=row['处理时间'],
                seconds=round(minutes * 60), text=row['用户自己填写的内容'], reply=row['回复内容'],
            ))
        if row['回复内容'].casefold() in {'[repeat]', '[ignore]', 'repeat', 'ignore'}:
            ignored += 1
            continue
        groups['反馈质量', owner].append(dict(
            id=row.get('反馈ID', ''), sheet='反馈 CSV', row=number,
            text=row['用户自己填写的内容'], result=row['回复内容'], time=row['反馈时间'], type=row.get('反馈标签', ''),
        ))
    if not period and feedback_source['start']:
        period = feedback_source['start'], feedback_source['end']
    start, end = period or (None, None)

    if audit.filename.lower().endswith('.xls'):
        book = xlrd.open_workbook(file_contents=audit.read())
        sheets = [(s.name, xls_rows(s, book.datemode)) for s in book.sheets()]
    else:
        book = openpyxl.load_workbook(audit.stream, read_only=True, data_only=True)
        sheets = [(s.title, iter(s.values)) for s in book.worksheets]
    try:
        for title, rows in sheets:
            if '举报' in title:
                module = '封禁处理'
            elif '审核' in title or '审批' in title:
                module = '内容审核'
            else:
                continue
            required = {'被举报内容', '被举报类型', '处理人ID', '操作结果', '处理时间'}
            for number, row in dictionaries(rows, required, title):
                owner = owners['audit_id'].get(row['处理人ID'])
                if not include_record(audit_source, owner, timestamp(row['处理时间']), period):
                    continue
                groups[module, owner].append(dict(
                    id=row.get('ID', ''), sheet=title, row=number,
                    text=row['被举报内容'], result=row['操作结果'], time=row['处理时间'],
                    type=title+' · '+row['被举报类型'], end=row.get('封禁结束时间', ''),
                ))
    finally:
        if hasattr(book, 'close'):
            book.close()

    stats = {}
    for owner, values in speeds.items():
        valid = [x for x in values if x is not None and x >= 0]
        normal = [x for x in valid if x <= limit]
        tickets = sorted(late_tickets[owner], key=lambda ticket: ticket['seconds'], reverse=True)
        stats[owner] = dict(total=len(values), late=len(tickets), tickets=tickets,
                            invalid=values.count(None), negative=sum(x is not None and x < 0 for x in values),
                            valid=len(valid), mean=round(sum(normal)/len(normal), 1) if normal else None)

    queues = {name: [] for name in ('反馈质量', '内容审核', '封禁处理')}
    totals = dict.fromkeys(queues, 0)
    for (module, owner), records in groups.items():
        totals[module] += len(records)
        count = math.ceil(len(records) * rules['sample_percent'][module] / 100)
        for row in random.sample(records, count):
            queues[module].append(dict(row, owner=owner))
    for queue in queues.values():
        random.shuffle(queue)
    modules = {}
    for module, queue in queues.items():
        source = feedback_source if module == '反馈质量' else audit_source
        source['pool'] += totals[module]
        source['sampled'] += len(queue)
        modules[module] = dict(pool=totals[module], sampled=len(queue))
    for source in (feedback_source, audit_source):
        source['excluded'] = source['total'] - source['included']
    errors = source_errors(feedback_source, '反馈 CSV') + source_errors(audit_source, '审核 Excel')
    preview = dict(start=start, end=end, errors=errors, ignored=ignored, modules=modules,
                   sources=dict(feedback=feedback_source, audit=audit_source))
    return dict(start=start, end=end, names=names, rules=rules, stats=stats, queues=queues, totals=totals,
                preview=preview)

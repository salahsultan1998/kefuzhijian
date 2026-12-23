import csv
from datetime import datetime
from io import BytesIO, StringIO
from unittest import TestCase
from unittest.mock import patch

from openpyxl import Workbook
from werkzeug.datastructures import FileStorage

from workbench.import_records import dictionaries, import_records


def feedback_row(received='2026-11-01 00:00:00', handled='2026-11-01 01:00:00',
                 owner=13, reply='回复'):
    return ['F1', owner, received, handled, '玩家反馈', reply]


def audit_row(time='2026-11-01', owner=6):
    return ['A1', owner, time, '头像', '原文', '通过']


class ImportChecks(TestCase):
    def test_ambiguous_source_fields_cannot_overwrite_owner_or_truncate_reply(self):
        rows = iter([['处理人ID', '处理人ID '], ['13', '14']])
        with self.assertRaisesRegex(ValueError, '重复列：处理人ID'):
            list(dictionaries(rows, {'处理人ID'}, '审核 Excel'))
        with self.assertRaisesRegex(ValueError, '反馈 CSV 第 2 行超出表头列数'):
            self.read([feedback_row() + ['多出的内容']], [audit_row()])

    def read(self, feedback, audit, filename='20261101_20261130.csv'):
        csv_data = StringIO()
        writer = csv.writer(csv_data)
        writer.writerow(['反馈ID', '处理人ID', '反馈时间', '处理时间', '用户自己填写的内容', '回复内容'])
        writer.writerows(feedback)
        workbook = Workbook()
        sheet = workbook.active
        sheet.title = '图片审批'
        sheet.append(['ID', '处理人ID', '处理时间', '被举报类型', '被举报内容', '操作结果'])
        for row in audit:
            sheet.append(row)
        stream = BytesIO()
        workbook.save(stream)
        stream.seek(0)
        rules = {'timeout_minutes': 360, 'sample_percent': {'反馈质量': 100, '内容审核': 100, '封禁处理': 100}}
        owners = {'feedback_id': {'13': 'one'}, 'audit_id': {'6': 'one'}}
        with patch('workbench.import_records.load_rules', return_value=(rules, owners, {'one': '客服'})):
            return import_records(FileStorage(BytesIO(csv_data.getvalue().encode()), filename=filename),
                                  FileStorage(stream, filename='audit.xlsx'))

    def test_wrong_month_or_unmatched_roster_blocks_creation(self):
        for feedback, audit, reason in [
            (feedback_row(), audit_row('2026-12-20'), '周期外'),
            (feedback_row(), audit_row(owner=555), '客服名单'),
            (feedback_row(owner=444), audit_row(), '客服名单'),
            (feedback_row('无效'), audit_row(), '时间格式'),
            (feedback_row(), audit_row('无效'), '时间格式'),
        ]:
            with self.subTest(reason=reason):
                preview = self.read([feedback], [audit])['preview']
                self.assertIn(reason, ''.join(preview['errors']))

    def test_partial_overlap_and_source_tracing(self):
        result = self.read([
            feedback_row('2026-10-31'), feedback_row(reply=' [REPEAT] '),
            feedback_row(reply='Ignore'), feedback_row(owner=999), feedback_row(),
        ], [
            audit_row('2026-10-31', owner=999), audit_row('无效'),
            audit_row(datetime(2026, 11, 30, 23, 59, 59)), audit_row('2026-12-01'),
        ])
        preview = result['preview']
        self.assertFalse(preview['errors'])
        self.assertEqual(preview['ignored'], 2)
        self.assertEqual(result['stats']['one']['total'], 3)
        source = preview['sources']['audit']
        self.assertEqual([source[k] for k in ('matched', 'unmatched', 'outside', 'invalid', 'excluded')],
                         [3, 1, 2, 1, 3])
        self.assertEqual(preview['modules']['反馈质量'], {'pool': 1, 'sampled': 1})
        self.assertEqual(preview['modules']['内容审核'], {'pool': 1, 'sampled': 1})
        for module, expected in [('反馈质量', ('F1', '反馈 CSV', 6)), ('内容审核', ('A1', '图片审批', 4))]:
            item, = result['queues'][module]
            self.assertEqual((item['id'], item['sheet'], item['row']), expected)

    def test_missing_filename_range_and_speed_denominator(self):
        result = self.read([
            feedback_row(handled='2026-11-01 06:00:00'),
            feedback_row(handled='2026-11-01 06:00:01'),
            feedback_row(handled='2026-10-31 23:59:59'),
            feedback_row(handled=''),
        ], [audit_row(), audit_row('2026-11-02')], filename='feedback.csv')
        self.assertEqual((result['start'], result['end']), ('2026-11-01', '2026-11-01'))
        self.assertEqual(result['preview']['sources']['audit']['outside'], 1)
        stats = result['stats']['one']
        self.assertEqual([stats[k] for k in ('total', 'valid', 'late', 'negative', 'invalid', 'mean')],
                         [4, 2, 1, 1, 1, 360.0])

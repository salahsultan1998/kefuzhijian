import json
import unittest

from grading import build_grades


class GradingTests(unittest.TestCase):
    def setUp(self):
        self.limits = {
            '反馈速度': 10, '反馈质量': 30, '内容审核': 15, '封禁处理': 15,
            '竞品完成度': 5, '竞品质量': 10, '游戏体验': 10, '建议': 5, '临时任务': 5,
        }
        self.period = {'id': 'abc', 'name': '月度考核', 'agents': [['a', '测试客服']]}
        self.data = {
            'stats': {'a': {'valid': 100, 'late': 0}},
            'queues': {name: [{'owner': 'a'}] for name in ('反馈质量', '内容审核', '封禁处理')},
        }
        self.state = {
            'scores-abc竞品报告': json.dumps({'a-score': 5, 'a-quality': 10}),
            'scores-abc游戏体验': json.dumps({'a-score': 10}),
            'scores-abc建议': json.dumps({'a-score': 5}),
            'scores-abc临时任务': json.dumps({'a-score': 5}),
        }
        for name, status in [('反馈质量', '合格'), ('内容审核', '正常'), ('封禁处理', '正常')]:
            self.state['decisions:abc:' + name] = json.dumps({'0': {'status': status}})

    def grades(self):
        return build_grades(self.period, self.data, self.state, self.limits)

    def test_missing_speed_empty_sample_and_unknown_need_reasons_even_for_zero(self):
        self.data['stats'] = {}
        self.data['queues']['反馈质量'] = []
        self.state['decisions:abc:内容审核'] = json.dumps({'0': {'status': '无法判断'}})
        self.assertFalse(self.grades()['complete'])
        overrides = {
            'a:反馈速度': {'score': 0, 'reason': '  '},
            'a:反馈质量': {'score': 28, 'reason': '人工复核'},
            'a:内容审核': {'score': 12, 'reason': '复查源记录'},
        }
        self.state['overrides:abc'] = json.dumps(overrides)
        self.assertFalse(self.grades()['complete'])
        overrides['a:反馈速度']['reason'] = '主管复查'
        self.state['overrides:abc'] = json.dumps(overrides)
        grades = self.grades()
        self.assertTrue(grades['complete'])
        self.assertEqual(grades['rows'][0]['total'], 90)
        self.assertEqual(grades['rows'][0]['cells'][0]['reason'], '主管复查')

    def test_override_cannot_bypass_pending_reviews_or_replace_computed_grade(self):
        self.data['queues']['内容审核'].append({'owner': 'a'})
        self.state['overrides:abc'] = json.dumps({'a:内容审核': {'score': 12, 'reason': '旧补录'}})
        self.assertFalse(self.grades()['complete'])
        self.state['decisions:abc:内容审核'] = json.dumps({'0': {'status': '正常'}, '1': {'status': '无法判断'}})
        self.assertEqual(self.grades()['rows'][0]['total'], 105)
        self.state['decisions:abc:内容审核'] = json.dumps({'0': {'status': '正常'}, '1': {'status': '错误'}})
        self.assertEqual(self.grades()['rows'][0]['total'], 97.5)

    def test_drafts_hide_old_decisions_and_cannot_be_overridden(self):
        for index, (name, good) in enumerate([('反馈质量', '合格'), ('内容审核', '正常'),
                                              ('封禁处理', '正常')], start=1):
            with self.subTest(module=name):
                key = 'decisions:abc:' + name
                original = self.state[key]
                self.state['overrides:abc'] = json.dumps({'a:' + name: {'score': 1, 'reason': '上次补录'}})
                for item in [
                    {'draft': {'status': good}},
                    {'status': good, 'draft': {'status': '无法判断'}},
                    {'status': '无法判断', 'draft': {'status': good}},
                    {'comment': '旧备注'},
                ]:
                    self.state[key] = json.dumps({'0': item})
                    result = self.grades()
                    self.assertFalse(result['complete'])
                    self.assertEqual(result['rows'][0]['cells'][index], {'score': None, 'note': '0/1 已查'})
                self.state[key] = json.dumps({'0': {'status': '无法判断'}})
                self.assertEqual(self.grades()['rows'][0]['cells'][index]['score'], 1)
                self.state[key] = original

    def test_pending_draft_is_excluded_from_partial_rate(self):
        self.data['queues']['反馈质量'].append({'owner': 'a'})
        self.state['decisions:abc:反馈质量'] = json.dumps({
            '0': {'status': '合格'},
            '1': {'status': '不合格', 'draft': {'status': '合格'}},
        })
        row = self.grades()['rows'][0]
        self.assertEqual(row['cells'][1], {'score': 30, 'note': '1/2 已查'})
        self.assertIsNone(row['total'])

    def test_manual_over_limit_prevents_finalization_and_config_changes_only_draft(self):
        self.data['stats']['a'] = {'valid': 1462, 'late': 23}
        final = self.grades()
        self.limits['反馈速度'] = 15
        self.assertEqual(final['rows'][0]['total'], 104.84)
        self.assertEqual(self.grades()['rows'][0]['total'], 109.76)
        for invalid in (None, '', 'NaN', -1, 5.5):
            self.state['scores-abc建议'] = json.dumps({'a-score': invalid})
            self.assertFalse(self.grades()['complete'])


if __name__ == '__main__':
    unittest.main()

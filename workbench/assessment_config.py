"""Load the assessment roster afresh for each import."""
import json
import math
from pathlib import Path

CONFIG = Path(__file__).resolve().parents[1] / 'config' / 'assessment.json'


def load_rules():
    try:
        rules = json.loads(CONFIG.read_text(encoding='utf-8'))
        timeout = rules['timeout_minutes']
        rates = rules['sample_percent']
        roster = rules['客服名单']
        if type(timeout) not in (int, float) or not math.isfinite(timeout) or timeout <= 0:
            raise ValueError('timeout_minutes 必须是正数')
        for module in ('反馈质量', '内容审核', '封禁处理'):
            rate = rates[module]
            if type(rate) not in (float, int) or not 0 <= rate <= 100:
                raise ValueError(module + ' 的抽检比例应为 0 至 100')
        owners = {'feedback_id': {}, 'audit_id': {}}
        names = {}
        seen_names = set()
        for index, person in enumerate(roster, start=1):
            name = person['名字'].strip()
            if not name or name in seen_names:
                raise ValueError(f'第 {index} 个名字为空或重复')
            seen_names.add(name)
            key = f'agent-{index}'
            names[key] = name
            for label, field in [('反馈后台的ID', 'feedback_id'), ('审核内容的ID', 'audit_id')]:
                value = person.get(label)
                if value is None or value == '':
                    continue
                if type(value) not in (int, str):
                    raise ValueError(f'{name} 的{label}应为数字或文本')
                source_id = str(value).strip()
                if not source_id:
                    continue
                if source_id in owners[field]:
                    raise ValueError(f'{label} 重复：{source_id}')
                owners[field][source_id] = key
        return rules, owners, names
    except (KeyError, TypeError, OSError, ValueError) as exc:
        raise ValueError(f'config/assessment.json 配置错误：{exc}') from exc

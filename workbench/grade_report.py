"""Printable supervisor summary. Raw samples never enter this report."""
import os
from datetime import datetime, timedelta, timezone
from functools import lru_cache
from io import BytesIO
from pathlib import Path
from xml.sax.saxutils import escape

import arabic_reshaper
from bidi import get_display
from reportlab.lib.colors import HexColor
from reportlab.lib.pagesizes import A4, landscape
from reportlab.lib.styles import ParagraphStyle
from reportlab.pdfbase import pdfmetrics
from reportlab.pdfbase.ttfonts import TTFont, TTFError
from reportlab.platypus import Paragraph, SimpleDocTemplate, Spacer, Table, TableStyle

from .grading import maximum


@lru_cache(maxsize=1)
def report_font():
    configured = os.environ.get('GRADE_PDF_FONT')
    paths = [configured] if configured else [
        '/System/Library/Fonts/Supplemental/Arial Unicode.ttf',
        '/System/Library/Fonts/STHeiti Light.ttc',
        '/usr/share/fonts/truetype/wqy/wqy-zenhei.ttc',
        '/usr/share/fonts/truetype/droid/DroidSansFallbackFull.ttf',
        'C:/Windows/Fonts/msyh.ttc',
    ]
    for path in paths:
        if not Path(path).is_file():
            continue
        try:
            font = TTFont('GradeChinese', path)
        except (TTFError, OSError):
            continue
        if ord('绩') in font.face.charToGlyph:
            pdfmetrics.registerFont(font)
            return font.fontName
    raise ValueError('未找到中文字体，请将 GRADE_PDF_FONT 指向支持中文的 TrueType 字体后重启')


def grade_pdf(period, grades, limits):
    font = report_font()
    output = BytesIO()
    width, height = landscape(A4)
    margin = 36
    right = width - margin
    ink, muted, teal = map(HexColor, ('#193544', '#516877', '#106C63'))
    status = '定稿' if period['status'] == '已完成' else '草稿'
    title = f"{period['start'][:7]} 客服绩效汇总"
    dates = f"{period['start']} 至 {period['end']}     ·     版本 v{period.get('version', 1)}"
    if period.get('finalizedAt'):
        at = datetime.fromisoformat(period['finalizedAt'].replace('Z', '+00:00'))
        dates += '     ·     定稿于 ' + at.astimezone(timezone(timedelta(hours=8))).strftime('%Y-%m-%d %H:%M 北京时间')
    doc = SimpleDocTemplate(output, pagesize=(width, height), title=title, author='客服绩效工作台',
                            leftMargin=margin, rightMargin=margin, topMargin=102, bottomMargin=52)

    def frame(canvas, doc):
        canvas.setFillColor(teal)
        canvas.rect(margin, height - 50, 4, 23, fill=1, stroke=0)
        canvas.setFillColor(ink)
        canvas.setFont(font, 20)
        canvas.drawString(margin + 14, height - 47, title)
        canvas.setFillColor(teal if status == '定稿' else HexColor('#99500A'))
        canvas.setFont(font, 13)
        canvas.drawRightString(right, height - 45, status)
        canvas.setFillColor(muted)
        canvas.setFont(font, 10)
        canvas.drawString(margin, height - 77, dates)
        canvas.drawRightString(right, height - 77,
                               f"已完成 {grades['completed']} / {len(grades['rows'])} 人     ·     满分 {grades['maximum']:g} 分")
        canvas.setStrokeColor(HexColor('#CCDADB'))
        canvas.line(margin, 42, right, 42)
        canvas.setFont(font, 9)
        canvas.drawString(margin, 24, '客服绩效工作台     /     内部考核')
        canvas.drawRightString(right, 24, f'第 {doc.page} 页')

    name_style = ParagraphStyle('name', fontName=font, fontSize=11, leading=15, wordWrap='CJK', textColor=ink)
    note_style = ParagraphStyle('note', parent=name_style, fontSize=10, leading=16, textColor=muted, spaceBefore=5)

    def paragraph(text, style):
        lines = [escape(get_display(arabic_reshaper.reshape(line))) for line in text.splitlines()]
        return Paragraph('<br/>'.join(lines), style)

    cols = grades['columns']
    rows = [['客服', *(f'{col}\n{maximum(limits, col):g} 分' for col in cols), '总分']]
    notes = []
    for row in grades['rows']:
        scores = [f"{cell['score']:g}" if cell['score'] is not None else '—' for cell in row['cells']]
        total = f"{row['total']:g}" if row['total'] is not None else '待完成'
        rows.append([paragraph(row['name'], name_style), *scores, total])
        for col, cell in zip(cols, row['cells']):
            if cell.get('reason'):
                notes.append(paragraph(f"{row['name']}   /   {col}   ·   {cell['score']} 分     {cell['reason']}", note_style))

    widths = [106, *([(doc.width - 178) / len(cols)] * len(cols)), 72]
    table = Table(rows, colWidths=widths, repeatRows=1, hAlign='CENTER')
    table.setStyle(TableStyle([
        ('FONT', (0, 0), (-1, -1), font, 11, 15),
        ('TEXTCOLOR', (0, 0), (-1, -1), ink),
        ('ALIGN', (1, 0), (-1, -1), 'CENTER'), ('VALIGN', (0, 0), (-1, -1), 'MIDDLE'),
        ('TOPPADDING', (0, 0), (-1, -1), 11), ('BOTTOMPADDING', (0, 0), (-1, -1), 11),
        ('LEFTPADDING', (0, 0), (0, -1), 12),
        ('ROWBACKGROUNDS', (0, 1), (-1, -1), [HexColor('#FFFFFF'), HexColor('#F3F7F8')]),
        ('BACKGROUND', (-1, 1), (-1, -1), HexColor('#E4F3EE')),
        ('TEXTCOLOR', (-1, 1), (-1, -1), teal),
        ('LINEBELOW', (0, 1), (-1, -1), .4, HexColor('#D8E3E6')),
        ('BACKGROUND', (0, 0), (-1, 0), ink), ('BACKGROUND', (-1, 0), (-1, 0), teal),
        ('TEXTCOLOR', (0, 0), (-1, 0), HexColor('#FFFFFF')), ('FONTSIZE', (0, 0), (-1, 0), 10),
    ]))
    story = [table]
    if status == '草稿':
        story.append(Paragraph('草稿仅供核对。抽检分数按已确认记录计算，横线表示暂无分数。', note_style))
    if notes:
        story.extend([Spacer(1, 16), Paragraph('主管补录', ParagraphStyle('label', parent=name_style, keepWithNext=True)), *notes])
    doc.build(story, onFirstPage=frame, onLaterPages=frame)
    output.seek(0)
    return output

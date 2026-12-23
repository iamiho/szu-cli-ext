"""导出 szu-cli grade detail 为多工作表公式化 Excel（兼容经典 query.py 分项文本格式）及可选 CSV。

致谢：成绩明细、平时/期末分项文本格式兼容与多工作表学分加权报表设计思路参考并致谢
Liunian06/GradeInquiry4SZU（https://github.com/Liunian06/GradeInquiry4SZU），详见仓库 README.md。
"""

import argparse
import csv
import json
import os
import re
import sys
from collections import OrderedDict
from copy import copy

import openpyxl
from openpyxl.styles import Alignment, Border, Font, PatternFill, Side
from openpyxl.utils import get_column_letter


def format_semester_label(term_id):
    """'2025-2026-2' -> '2025-2026 第2学期'。"""
    if not term_id:
        return "未知"
    parts = str(term_id).split("-")
    if len(parts) == 3:
        return f"{parts[0]}-{parts[1]} 第{parts[2]}学期"
    return str(term_id)


def parse_split_txt(path):
    """解析 query_output.txt，按教学班ID返回平时/期末成绩与系数。"""
    try:
        with open(path, "r", encoding="utf-8") as f:
            text = f.read()
    except UnicodeDecodeError:
        with open(path, "r", encoding="gbk") as f:
            text = f.read()

    pattern = re.compile(
        r"(.+?)\s*\(教学班ID=(\d+)\):\s*"
        r"学期([^,]+),\s*学分([\d.]+),\s*平时成绩系数([\d.]+),\s*平时成绩([\d.]+),\s*"
        r"期末成绩系数([\d.]+),\s*期末成绩([\d.]+|None),\s*"
        r"总评([\d.]+)"
    )
    mapping = {}
    for line in text.splitlines():
        m = pattern.match(line.strip())
        if not m:
            continue
        qmcj_str = m.group(8)
        mapping[m.group(2)] = {
            "psxs": float(m.group(5)),
            "pscj": float(m.group(6)),
            "qmxs": float(m.group(7)),
            "qmcj": float(qmcj_str) if qmcj_str != "None" else None,
        }
    return mapping


def weighted_stats(items):
    """计算子集总学分、计分/绩点学分与学分加权均分/GPA。"""
    total_xf = sum((r.get("credit") or 0) for r in items)
    scored = [r for r in items if r.get("percentageScore") is not None and (r.get("credit") or 0) > 0]
    gpad = [r for r in items if r.get("gradePoint") is not None and (r.get("credit") or 0) > 0]
    scored_xf = sum(r["credit"] for r in scored)
    gpa_xf = sum(r["credit"] for r in gpad)
    avg_score = sum(r["percentageScore"] * r["credit"] for r in scored) / scored_xf if scored_xf > 0 else None
    avg_gpa = sum(r["gradePoint"] * r["credit"] for r in gpad) / gpa_xf if gpa_xf > 0 else None
    return total_xf, scored_xf, gpa_xf, avg_score, avg_gpa


def build_styles():
    thin = Side(style="thin")
    return {
        "header_font": Font(name="微软雅黑", size=11, bold=True, color="FFFFFF"),
        "header_fill": PatternFill("solid", fgColor="4472C4"),
        "header_align": Alignment(horizontal="center", vertical="center", wrap_text=True),
        "title_font": Font(name="微软雅黑", size=16, bold=True),
        "note_font": Font(name="微软雅黑", size=9, color="333333"),
        "body_font": Font(name="微软雅黑", size=10),
        "bold_font": Font(name="微软雅黑", size=11, bold=True),
        "center": Alignment(horizontal="center", vertical="center"),
        "left": Alignment(horizontal="left", vertical="center"),
        "right": Alignment(horizontal="right", vertical="center"),
        "border": Border(left=thin, right=thin, top=thin, bottom=thin),
        "sem_fill": PatternFill("solid", fgColor="BDD7EE"),
        "sem_font": Font(name="微软雅黑", size=11, bold=True, color="1F4E79"),
        "avg_fill": PatternFill("solid", fgColor="D6E4F0"),
        "total_fill": PatternFill("solid", fgColor="FCE4D6"),
        "total_font": Font(name="微软雅黑", size=12, bold=True, color="C00000"),
        "grade_fills": {
            "A+": PatternFill("solid", fgColor="C6EFCE"),
            "A": PatternFill("solid", fgColor="D9EAD3"),
            "B+": PatternFill("solid", fgColor="FFF2CC"),
            "B": PatternFill("solid", fgColor="FFF2CC"),
            "C+": PatternFill("solid", fgColor="FCE4D6"),
            "C": PatternFill("solid", fgColor="FCE4D6"),
            "D": PatternFill("solid", fgColor="F4CCCC"),
            "F": PatternFill("solid", fgColor="F4CCCC"),
        },
    }


def make_sheet_header(ws, title, subtitle, headers, widths, st):
    ncols = len(headers)
    ws.merge_cells(start_row=1, start_column=1, end_row=1, end_column=ncols)
    tc = ws.cell(1, 1, title)
    tc.font = st["title_font"]
    tc.alignment = st["center"]
    ws.row_dimensions[1].height = 28

    ws.merge_cells(start_row=2, start_column=1, end_row=2, end_column=ncols)
    nc = ws.cell(2, 1, subtitle)
    nc.font = st["note_font"]
    nc.alignment = Alignment(horizontal="left", vertical="center", wrap_text=True)
    ws.row_dimensions[2].height = 24

    for col, (h, w) in enumerate(zip(headers, widths), 1):
        c = ws.cell(3, col, h)
        c.font = st["header_font"]
        c.fill = st["header_fill"]
        c.alignment = st["header_align"]
        c.border = st["border"]
        ws.column_dimensions[get_column_letter(col)].width = w
    ws.row_dimensions[3].height = 26
    ws.freeze_panes = "A4"
    ws.sheet_view.showGridLines = False


def write_classic_summary_sheet(ws, items, st, subtitle):
    """经典「成绩汇总」视图（按学期分隔）。"""
    headers = ["序号", "课程名称", "教学班ID", "学期", "学分", "总评成绩", "等级", "绩点", "平时成绩", "期末成绩"]
    widths = [7, 34, 24, 20, 8, 11, 8, 10, 11, 11]
    make_sheet_header(ws, "深圳大学成绩汇总表", subtitle, headers, widths, st)

    semesters = OrderedDict()
    for r in items:
        label = r["semesterLabel"]
        semesters.setdefault(label, []).append(r)

    row = 4
    seq = 0
    for sem_label, sem_items in semesters.items():
        ws.merge_cells(start_row=row, start_column=1, end_row=row, end_column=len(headers))
        sc = ws.cell(row, 1, f"▌ {sem_label}")
        sc.font = st["sem_font"]
        sc.fill = st["sem_fill"]
        sc.alignment = st["left"]
        for ci in range(1, len(headers) + 1):
            ws.cell(row, ci).border = st["border"]
            ws.cell(row, ci).fill = st["sem_fill"]
        ws.row_dimensions[row].height = 22
        row += 1

        for r in sem_items:
            seq += 1
            vals = [
                seq,
                r.get("courseName"),
                r.get("teachingClassId"),
                sem_label,
                r.get("credit"),
                r.get("percentageScore"),
                r.get("letterGrade"),
                r.get("gradePoint"),
                r.get("pscj"),
                r.get("qmcj"),
            ]
            for ci, v in enumerate(vals, 1):
                c = ws.cell(row, ci, v)
                c.font = st["body_font"]
                c.border = st["border"]
                c.alignment = st["left"] if ci == 2 else st["center"]
                if ci == 7 and v in st["grade_fills"]:
                    c.fill = st["grade_fills"][v]
                if ci == 6 and v is not None:
                    c.number_format = "0.0"
                if ci == 8 and v is not None:
                    c.number_format = "0.0"
            row += 1

        total_xf, _, _, avg_score, avg_gpa = weighted_stats(sem_items)
        ws.merge_cells(start_row=row, start_column=1, end_row=row, end_column=4)
        sub = ws.cell(row, 1, f"学期小计（{len(sem_items)} 门，{total_xf:.1f} 学分）")
        sub.font = st["bold_font"]
        sub.alignment = st["right"]
        for ci in range(1, len(headers) + 1):
            ws.cell(row, ci).border = st["border"]
            ws.cell(row, ci).fill = st["avg_fill"]
        ws.cell(row, 5, round(total_xf, 2)).font = st["bold_font"]
        ws.cell(row, 5).alignment = st["center"]
        c_sc = ws.cell(row, 6, round(avg_score, 2) if avg_score is not None else None)
        c_sc.font = st["bold_font"]
        c_sc.alignment = st["center"]
        c_sc.number_format = "0.00"
        ws.cell(row, 7, "加权").font = st["bold_font"]
        ws.cell(row, 7).alignment = st["center"]
        c_gp = ws.cell(row, 8, round(avg_gpa, 5) if avg_gpa is not None else None)
        c_gp.font = st["bold_font"]
        c_gp.alignment = st["center"]
        c_gp.number_format = "0.00000"
        row += 2

    if items:
        total_xf, _, _, avg_score, avg_gpa = weighted_stats(items)
        ws.merge_cells(start_row=row, start_column=1, end_row=row, end_column=4)
        tot = ws.cell(row, 1, f"总平均（{len(items)} 门有效课程，{total_xf:.1f} 学分）")
        tot.font = st["total_font"]
        tot.alignment = st["right"]
        for ci in range(1, len(headers) + 1):
            ws.cell(row, ci).border = st["border"]
            ws.cell(row, ci).fill = st["total_fill"]
        ws.cell(row, 5, round(total_xf, 2)).font = st["total_font"]
        ws.cell(row, 5).alignment = st["center"]
        c_sc = ws.cell(row, 6, round(avg_score, 2) if avg_score is not None else None)
        c_sc.font = st["total_font"]
        c_sc.alignment = st["center"]
        c_sc.number_format = "0.00"
        ws.cell(row, 7, "加权").font = st["total_font"]
        ws.cell(row, 7).alignment = st["center"]
        c_gp = ws.cell(row, 8, round(avg_gpa, 5) if avg_gpa is not None else None)
        c_gp.font = st["total_font"]
        c_gp.alignment = st["center"]
        c_gp.number_format = "0.00000"


def generate_workbook(items, output_path, merged_count, merge_txt):
    st = build_styles()
    wb = openpyxl.Workbook()

    source_note = "来源：szu-cli grade detail（ehall xscjcx.do 实时拉取）；平均成绩与绩点均按学分加权。"
    if merge_txt:
        source_note += f" 已按教学班ID合并平时/期末分项 {merged_count} 门（来源：{os.path.basename(merge_txt)}）。"

    # 17 列完整明细
    headers = [
        "序号", "课程名称", "课程号", "教学班ID", "学期", "学年",
        "课程性质", "课程类别", "开课单位", "学分", "总评成绩", "等级",
        "绩点", "平时成绩", "期末成绩", "考核方式", "修读方式",
    ]
    widths = [7, 34, 14, 24, 20, 13, 10, 16, 22, 8, 11, 8, 10, 11, 11, 10, 10]

    # 先创建所有页，最终按顺序排好并激活「学年汇总」
    ws_classic = wb.active
    ws_classic.title = "成绩汇总"
    write_classic_summary_sheet(ws_classic, items, st, source_note)

    ws_all = wb.create_sheet("全部课程")
    make_sheet_header(ws_all, "全部课程明细（可筛选）", source_note, headers, widths, st)

    for idx, r in enumerate(items, 1):
        row = idx + 3
        vals = [
            idx,
            r.get("courseName"),
            r.get("courseCode"),
            r.get("teachingClassId"),
            r.get("semesterLabel"),
            r.get("academicYear") or "未知学年",
            r.get("courseNature"),
            r.get("courseCategory"),
            r.get("department"),
            r.get("credit"),
            r.get("percentageScore"),
            r.get("letterGrade"),
            r.get("gradePoint"),
            r.get("pscj"),
            r.get("qmcj"),
            r.get("examType"),
            r.get("studyMode"),
        ]
        for ci, v in enumerate(vals, 1):
            c = ws_all.cell(row, ci, v)
            c.font = st["body_font"]
            c.border = st["border"]
            c.alignment = st["left"] if ci in (2, 9) else st["center"]
            if ci == 12 and v in st["grade_fills"]:
                c.fill = st["grade_fills"][v]
            if ci == 11 and v is not None:
                c.number_format = "0.0"
            if ci == 13 and v is not None:
                c.number_format = "0.0"

    last = max(4, ws_all.max_row)
    has_data = len(items) > 0
    if has_data:
        ws_all.auto_filter.ref = f"A3:Q{last}"

    all_sem = f"'全部课程'!$E$4:$E${last}"
    all_year = f"'全部课程'!$F$4:$F${last}"
    all_xf = f"'全部课程'!$J$4:$J${last}"
    all_score = f"'全部课程'!$K$4:$K${last}"
    all_gpa = f"'全部课程'!$M$4:$M${last}"

    years = sorted({r.get("academicYear") or "未知学年" for r in items})
    semesters = list(OrderedDict.fromkeys(r["semesterLabel"] for r in items))

    year_sheets = []
    for year in years:
        ws_y = wb.create_sheet(year)
        make_sheet_header(ws_y, f"{year} 学年成绩明细", source_note, headers, widths, st)
        src_rows = [i for i in range(4, last + 1) if ws_all.cell(i, 6).value == year]
        for offset, srow in enumerate(src_rows, 4):
            for ci in range(1, 18):
                if ci == 1:
                    val = offset - 3
                elif ci in (11, 13, 14, 15):
                    col_let = get_column_letter(ci)
                    val = f'=IF(ISBLANK(\'全部课程\'!{col_let}{srow}),"",\'全部课程\'!{col_let}{srow})'
                else:
                    val = f"='全部课程'!{get_column_letter(ci)}{srow}"
                c = ws_y.cell(offset, ci, val)
                c._style = copy(ws_all.cell(srow, ci)._style)
        end = 3 + len(src_rows)
        if src_rows:
            ws_y.auto_filter.ref = f"A3:Q{end}"
        srow_tot = end + 1
        ws_y.merge_cells(start_row=srow_tot, start_column=1, end_row=srow_tot, end_column=9)
        lbl = ws_y.cell(srow_tot, 1, f"{year} 学年小计（按学分加权）")
        lbl.font = st["bold_font"]
        lbl.alignment = st["right"]
        for ci in range(1, 18):
            ws_y.cell(srow_tot, ci).fill = st["avg_fill"]
            ws_y.cell(srow_tot, ci).border = st["border"]
        c_xf = ws_y.cell(srow_tot, 10, f'=SUMIF({all_year},"{year}",{all_xf})')
        c_xf.font = st["bold_font"]
        c_xf.alignment = st["center"]
        c_xf.number_format = "0.0"

        c_sc = ws_y.cell(
            srow_tot,
            11,
            f'=IFERROR(SUMPRODUCT(--({all_year}="{year}"),{all_xf},{all_score})/SUMIFS({all_xf},{all_year},"{year}",{all_score},">=0"),0)',
        )
        c_sc.font = st["bold_font"]
        c_sc.alignment = st["center"]
        c_sc.number_format = "0.00"

        c_gp = ws_y.cell(
            srow_tot,
            13,
            f'=IFERROR(SUMPRODUCT(--({all_year}="{year}"),{all_xf},{all_gpa})/SUMIFS({all_xf},{all_year},"{year}",{all_gpa},">=0"),0)',
        )
        c_gp.font = st["bold_font"]
        c_gp.alignment = st["center"]
        c_gp.number_format = "0.00000"
        year_sheets.append(ws_y)

    # 汇总页：学年汇总 / 学期汇总（全部动态公式引用「全部课程」）
    sum_headers = ["统计维度", "课程门数", "总学分", "计分学分", "加权平均成绩", "加权平均绩点"]
    sum_widths = [24, 12, 12, 12, 18, 18]

    def build_summary_sheet(name, title, groups, criteria_ref):
        ws_s = wb.create_sheet(name)
        ws_s.cell(3, 1)  # ensure sheet exists
        hdrs = [name[:2]] + sum_headers[1:]
        make_sheet_header(ws_s, title, source_note, hdrs, sum_widths, st)
        for i, grp in enumerate(groups, 4):
            ws_s.cell(i, 1, grp)
            ws_s.cell(i, 2, f"=COUNTIF({criteria_ref},A{i})")
            ws_s.cell(i, 3, f"=SUMIF({criteria_ref},A{i},{all_xf})")
            ws_s.cell(i, 4, f'=SUMIFS({all_xf},{criteria_ref},A{i},{all_score},">=0")')
            ws_s.cell(
                i,
                5,
                f"=IFERROR(SUMPRODUCT(--({criteria_ref}=A{i}),{all_xf},{all_score})/D{i},0)",
            )
            ws_s.cell(
                i,
                6,
                f'=IFERROR(SUMPRODUCT(--({criteria_ref}=A{i}),{all_xf},{all_gpa})/SUMIFS({all_xf},{criteria_ref},A{i},{all_gpa},">=0"),0)',
            )
            for ci in range(1, 7):
                c = ws_s.cell(i, ci)
                c.font = st["body_font"]
                c.alignment = st["center"]
                c.border = st["border"]
            ws_s.cell(i, 3).number_format = "0.0"
            ws_s.cell(i, 4).number_format = "0.0"
            ws_s.cell(i, 5).number_format = "0.00"
            ws_s.cell(i, 6).number_format = "0.00000"

        if groups:
            ws_s.auto_filter.ref = f"A3:F{3 + len(groups)}"

        trow = 4 + len(groups)
        ws_s.cell(trow, 1, "全部课程合计")
        if groups:
            ws_s.cell(trow, 2, f"=SUM(B4:B{trow - 1})")
            ws_s.cell(trow, 3, f"=SUM(C4:C{trow - 1})")
            ws_s.cell(trow, 4, f"=SUM(D4:D{trow - 1})")
            ws_s.cell(trow, 5, f"=IFERROR(SUMPRODUCT({all_xf},{all_score})/D{trow},0)")
            ws_s.cell(trow, 6, f'=IFERROR(SUMPRODUCT({all_xf},{all_gpa})/SUMIFS({all_xf},{all_gpa},">=0"),0)')
        for ci in range(1, 7):
            c = ws_s.cell(trow, ci)
            c.font = st["bold_font"]
            c.fill = st["total_fill"]
            c.alignment = st["center"]
            c.border = st["border"]
        ws_s.cell(trow, 3).number_format = "0.0"
        ws_s.cell(trow, 4).number_format = "0.0"
        ws_s.cell(trow, 5).number_format = "0.00"
        ws_s.cell(trow, 6).number_format = "0.00000"
        return ws_s

    ws_year_sum = build_summary_sheet("学年汇总", "学年汇总", years, all_year)
    ws_sem_sum = build_summary_sheet("学期汇总", "学期汇总", semesters, all_sem)

    # 重排页签顺序：学年汇总 -> 学期汇总 -> 全部课程 -> 各学年 -> 成绩汇总
    ordered = [ws_year_sum, ws_sem_sum, ws_all] + year_sheets + [ws_classic]
    wb._sheets = ordered
    wb.active = 0

    os.makedirs(os.path.dirname(output_path) or ".", exist_ok=True)
    wb.save(output_path)
    return [ws.title for ws in wb._sheets]


def write_csv(items, csv_path):
    os.makedirs(os.path.dirname(csv_path) or ".", exist_ok=True)
    fieldnames = [
        "序号", "课程名称", "课程号", "教学班ID", "学期", "学年",
        "课程性质", "课程类别", "开课单位", "学分", "总评成绩", "等级",
        "绩点", "平时成绩", "期末成绩", "考核方式", "修读方式",
    ]
    with open(csv_path, "w", encoding="utf-8-sig", newline="") as f:
        writer = csv.writer(f)
        writer.writerow(fieldnames)
        for idx, r in enumerate(items, 1):
            writer.writerow([
                idx,
                r.get("courseName"),
                r.get("courseCode"),
                r.get("teachingClassId"),
                r.get("semesterLabel"),
                r.get("academicYear") or "未知学年",
                r.get("courseNature"),
                r.get("courseCategory"),
                r.get("department"),
                r.get("credit"),
                r.get("percentageScore"),
                r.get("letterGrade"),
                r.get("gradePoint"),
                r.get("pscj"),
                r.get("qmcj"),
                r.get("examType"),
                r.get("studyMode"),
            ])


def format_text_value(value):
    """输出与旧 query.py 兼容的简单数值文本。"""
    if value is None:
        return "None"
    if isinstance(value, float) and value.is_integer():
        return str(int(value))
    return str(value)


def write_legacy_txt(items, txt_path):
    """将本次实时结果写成旧脚本可解析的文本，便于快速检索和兼容旧报表。"""
    os.makedirs(os.path.dirname(txt_path) or ".", exist_ok=True)
    with open(txt_path, "w", encoding="utf-8") as f:
        for r in items:
            f.write(
                f"{r.get('courseName')} (教学班ID={r.get('teachingClassId')}): "
                f"学期{r.get('termId')}, 学分{format_text_value(r.get('credit'))}, "
                f"平时成绩系数{format_text_value(r.get('psxs'))}, "
                f"平时成绩{format_text_value(r.get('pscj'))}, "
                f"期末成绩系数{format_text_value(r.get('qmxs'))}, "
                f"期末成绩{format_text_value(r.get('qmcj'))}, "
                f"总评{format_text_value(r.get('percentageScore'))}\n"
            )


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--out", required=True)
    parser.add_argument("--csv", default=None)
    parser.add_argument("--txt", default=None)
    parser.add_argument("--merge-txt", default=None)
    args = parser.parse_args()

    payload = json.loads(sys.stdin.buffer.read().decode("utf-8"))
    raw_items = [r for r in payload.get("items", []) if r.get("valid") is not False]

    split_map = {}
    if args.merge_txt:
        if not os.path.exists(args.merge_txt):
            raise FileNotFoundError(f"merge-txt file not found: {args.merge_txt}")
        split_map = parse_split_txt(args.merge_txt)

    live_split_count = 0
    legacy_split_count = 0
    items = []
    for r in raw_items:
        rec = dict(r)
        rec["semesterLabel"] = format_semester_label(r.get("termId"))
        split = split_map.get(str(r.get("teachingClassId") or ""))
        live_has_split = any(
            rec.get(key) is not None
            for key in ("pscj", "psxs", "qmcj", "qmxs")
        )
        if live_has_split:
            live_split_count += 1
        elif split:
            # 兼容旧版 query_output.txt：仅在实时接口没有分项字段时使用。
            legacy_split_count += 1
            rec["pscj"] = split["pscj"]
            rec["psxs"] = split["psxs"]
            rec["qmcj"] = split["qmcj"]
            rec["qmxs"] = split["qmxs"]
        else:
            rec["pscj"] = None
            rec["psxs"] = None
            rec["qmcj"] = None
            rec["qmxs"] = None
        items.append(rec)

    merged_count = live_split_count + legacy_split_count
    sheets = generate_workbook(items, args.out, merged_count, args.merge_txt)
    if args.csv:
        write_csv(items, args.csv)
    if args.txt:
        write_legacy_txt(items, args.txt)

    output_json = json.dumps(
        {
            "outputPath": args.out,
            "csvPath": args.csv,
            "txtPath": args.txt,
            "rowCount": len(items),
            "mergedSplitCount": merged_count,
            "liveSplitCount": live_split_count,
            "legacySplitCount": legacy_split_count,
            "sheets": sheets,
        },
        ensure_ascii=False,
    )
    sys.stdout.buffer.write((output_json + "\n").encode("utf-8"))
    sys.stdout.buffer.flush()


if __name__ == "__main__":
    main()

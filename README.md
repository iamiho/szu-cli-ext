# szu-cli-ext

为深圳大学开源命令行工具 [`szu-cli`](https://github.com/AwesomeHou/szu-cli)（`>= 0.2.21`）提供的**跨平台查询与成绩扩展补丁包**。零第三方 Node 依赖，仅复用用户本地已登录的 `szu-cli` 浏览器会话，不收集、不上传任何账号凭据或成绩数据。

## 新增命令

| 命令 | 说明 |
|---|---|
| `szu-cli exam status` / `szu-cli exam list [--term YYYY-YYYY-N] [--headed]` | 查询个人考试安排（时间、考场、座位、教师、周次），默认返回当前学期 |
| `szu-cli grade detail [--term YYYY-YYYY-N] [--headed]` | 拉取官方百分制总评成绩明细，并按学期、学年与全局汇总学分加权平均分（2 位小数）与加权 GPA（5 位小数） |
| `szu-cli grade export [--term ...] [--out path.xlsx] [--csv path.csv] [--txt path.txt] [--merge-txt query_output.txt] [--headed]` | 一键导出多工作表公式化 Excel（含 `学年汇总`、`学期汇总`、`全部课程`、各学年独立页与经典 `成绩汇总` 页）、可选 UTF-8-SIG CSV 与兼容旧报表的 `--txt` 文本 |
| `szu-cli gpa [--term YYYY-YYYY-N] [--headed]` | 单会话聚合官方累计 GPA / 专业排名（成长记录）与百分制学分加权均分 |
| `szu-cli credit [--no-current] [--timeout 秒] [--headed]` | 单会话合并「学业完成度 + 本学期在修课」，自动扣减在修学分并显示各模块真实剩余学分 |

## 环境要求

- Node.js `>= 20`
- 已全局安装并完成登录的 `szu-cli`（建议 `>= 0.2.21`）
- 仅 `grade export` 需要：Python 3 与 `openpyxl`（见 [requirements.txt](requirements.txt)）

## 快速安装

```bash
# 1. 确保已安装并登录 szu-cli
npm install -g szu-cli@latest
szu-cli auth login

# 2. 若需使用 Excel 导出，安装 openpyxl
pip install -r requirements.txt

# 3. 注入扩展（Windows / macOS / Linux 通用，幂等）
npm run patch
# 或者：node patch.mjs
# 也可手动指定 szu-cli 安装目录：node patch.mjs --target /path/to/szu-cli
```

Windows PowerShell 用户也可直接运行：

```powershell
pwsh -NoProfile -ExecutionPolicy Bypass -File .\patch_szu_cli.ps1
```

## 常用示例

```bash
# 查询本学期考试安排
szu-cli exam list

# 查询某学期百分制成绩明细与加权统计
szu-cli grade detail --term 2025-2026-2

# 导出多工作表 Excel 成绩报表（默认输出到当前目录 szu_grades.xlsx）
szu-cli grade export

# 导出时同步生成 CSV 与兼容旧格式的文本，或合并历史分项文本
szu-cli grade export --out ./grades.xlsx --csv ./grades.csv --txt ./query_output.txt --merge-txt ./query_output.txt

# 查询官方累计 GPA / 专业排名 + 百分制加权均分
szu-cli gpa

# 查询扣除本学期在修课程后的各模块真实剩余学分
szu-cli credit
```

## 环境变量

| 变量 | 说明 | 默认值 |
|---|---|---|
| `SZU_CLI_PYTHON` | 指定 `grade export` 调用的 Python 解释器路径 | 自动探测 `python3` / `python` / `py -3` 中已安装 `openpyxl` 的环境 |
| `SZU_CLI_GRADE_OUT` | 指定 `grade export` 默认输出 Excel 路径 | 当前工作目录下的 `szu_grades.xlsx` |

## 升级与卸载

- **升级 `szu-cli` 后**：运行 `npm install -g szu-cli@latest` 会覆盖全局包源码，重跑一次 `npm run patch` 即可恢复全部扩展命令。
- **卸载扩展**：运行 `npm run unpatch`（或 `node unpatch.mjs`），会自动从备份还原原始 `src/main.js` 并删除注入的模块文件。

## 数据口径与说明

- **平时 / 期末分项成绩**：深圳大学当前教务 `xscjcx.do` 接口向学生端仅返回总评百分制成绩 `ZCJ`、等级、绩点与课程属性，不再下发平时成绩与期末成绩字段。若你保留了早期工具导出的 `query_output.txt`，可通过 `--merge-txt` 按教学班 ID（`JXBID`）自动回填平时/期末分项。
- **非百分制课程（如“通过”）**：`weightedScore` 仅按有数值百分制成绩且学分 `> 0` 的课程加权；`weightedGpa` 仅按有数值绩点且学分 `> 0` 的课程加权。导出的 Excel 公式使用 `SUMIFS(..., ">=0")` 作分母，避免空值导致 `#VALUE!` 或拉低均分。
- **隐私与免责声明**：本工具仅在本地调用你本人已登录的教务接口，不包含任何内置账号、Cookie 或个人数据。请仅用于个人学习与学业查询，遵守学校相关管理规定。

## 致谢（Acknowledgements）

- 感谢上游开源项目 [AwesomeHou/szu-cli](https://github.com/AwesomeHou/szu-cli)（MIT License）提供了结构清晰的深圳大学命令行基础框架、Playwright 浏览器会话管理与教务适配器设计。
- 感谢深圳大学开源项目 [Liunian06/GradeInquiry4SZU](https://github.com/Liunian06/GradeInquiry4SZU)（深大平时成绩查询助手），本扩展的成绩计算口径、平时/期末分项 `query_output.txt` 兼容解析与多工作表学分加权 Excel 报表设计思路致谢并参考了相关实现。
- 其他深大开源生态项目参考：[MattDong123/tools4szu](https://github.com/MattDong123/tools4szu)、[Shelby-Lv/szu](https://github.com/Shelby-Lv/szu)。

## License

[MIT](LICENSE)

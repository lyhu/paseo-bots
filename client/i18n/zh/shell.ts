export const shell: Record<string, string> = {
  // 侧栏与外壳基础文案
  Bots: "Bots",
  Chat: "聊天",
  "New bot": "新建 Bot",
  "Back to Bots": "返回 Bots",
  "Bot list options": "Bot 列表选项",
  "Bot actions": "Bot 操作",
  "Chat actions": "聊天操作",
  "New chat": "新建聊天",
  "New chat with {{name}}": "与 {{name}} 新建聊天",
  "{{host}} offline": "{{host}} 离线",
  "Loading chats": "正在加载聊天",
  "Find bots…": "查找 Bot…",
  Pinned: "已固定",

  // 空态
  "No matching bots": "没有匹配的 Bot",
  "Search by name, role or description.": "按名称、角色或描述搜索。",
  "Clear search": "清除搜索",
  "No bots on this team": "此团队没有 Bot",
  "Add bots to it in the team's settings.": "在团队设置中添加 Bot。",
  "Edit team": "编辑团队",
  "All bots are archived": "所有 Bot 均已归档",
  "Show archived bots to see them here.": "显示已归档的 Bot 即可在此查看。",
  "Show archived": "显示已归档",
  "No bots yet": "还没有 Bot",
  "Create a bot to get started": "创建一个 Bot 开始使用",

  // 侧栏 footer
  Inbox: "收件箱",
  "Everything waiting on your answer, across bots": "所有 Bot 中等待你回复的事项",
  "Team map": "团队地图",
  "Skills & Tools": "技能与工具",

  // 聊天状态
  "Needs input": "需要输入",
  Failed: "失败",
  "Ready to review": "可查看",
  Working: "运行中",

  // BotsSurface 加载/错误/重置
  "Loading bots": "正在加载 Bot",
  "Couldn't read bots: {{error}}": "无法读取 Bot：{{error}}",
  "Reset bots": "重置 Bot",
  "Replaces the unreadable bot list with an empty one.": "用一个空列表替换无法读取的 Bot 列表。",
  "Reset bot settings?": "重置 Bot 设置？",
  "This replaces all saved bot definitions, teams and preferences on this host with empty settings. Existing chats and memory files stay on the host.": "这会用空白设置替换此主机上所有已保存的 Bot 定义、团队和偏好。现有聊天和记忆文件仍保留在主机上。",
  "Reset settings": "重置设置",
  "Unable to copy": "无法复制",
  "{{name}} settings": "{{name}} 设置",

  // 确认与提示
  "Delete team?": "删除团队？",
  'Delete the "{{name}}" team? Its bots stay, without a team.': '删除“{{name}}”团队？其中的 Bot 会保留，但不再属于任何团队。',
  "Restored. Undo it from History if needed.": "已恢复。如有需要可在历史记录中撤销。",
  Setup: "设置",
  "Delete preset": "删除预设",
  'Delete the "{{name}}" preset? Bots made from it stay.': '删除“{{name}}”预设？由它创建的 Bot 会保留。',
  "Rename bot": "重命名 Bot",
  "Unable to save": "无法保存",
  "{{host}} is offline.": "{{host}} 离线。",
  "Couldn't start: {{error}}": "无法启动：{{error}}",

  // Bot 模板（角色名/标题/描述）
  Assistant: "助手",
  "General assistant": "通用助手",
  "Answers questions, drafts text, and takes on whatever you hand it.": "回答问题、起草文本，并承担你交给它的任何工作。",
  "Email triage": "邮件分拣",
  "Reads your inbox, flags what needs you, and drafts replies for approval.": "阅读你的收件箱，标出需要你处理的事项，并起草待批准的回复。",
  Scout: "侦察",
  Researcher: "研究员",
  "Digs through the web and your files, and comes back with a sourced brief.": "深入检索网络和你的文件，带回一份附有来源的简报。",
  Watch: "守望",
  "Community monitor": "社区监控",
  "Watches Discord, Slack, or forums and reports what matters, on a schedule.": "定期查看 Discord、Slack 或论坛，并汇报重要内容。",
  Ops: "运营",
  Operations: "运营",
  "Keeps calendars, tasks, and follow-ups moving; nudges you before things slip.": "推动日程、任务和后续事项；在事情延误前提醒你。",

  // Bot 设置小节标题（供 translate(botSectionTitle) 使用）
  "Bot settings": "Bot 设置",
  Overview: "概览",
  Identity: "身份",
  Soul: "常驻指令",
  Skills: "技能",
  Playbooks: "操作手册",
  Memory: "记忆",
  Routines: "例程",
  Access: "访问权限",
  Model: "模型",
  Permissions: "权限",
  History: "历史",
  Usage: "用量",

  // NewBotDialog
  "Start from": "起始方式",
  "Blank bot": "空白 Bot",
  "Set everything up yourself in the settings panel.": "在设置面板中自行完成全部配置。",
  "Your presets": "你的预设",
  "Bots you saved as presets from their menu. Deleting a preset leaves bots made from it unchanged.": "你从 Bot 菜单保存的预设。删除预设不会影响由它创建的 Bot。",
  Manage: "管理",
  "Deleting…": "删除中…",
  "Defaults for new bots": "新 Bot 默认设置",
  "Provider, model and permissions for new bots": "新 Bot 的提供商、模型和权限",
  Configure: "配置",
  Import: "导入",
  "Paste a bot or team file from paseo-bots. Routines arrive paused, skills need a review and secrets must be filled in again.": "粘贴来自 paseo-bots 的 Bot 或团队文件。例程会以暂停状态导入，技能需要复查，密钥需重新填写。",
  "Bot or team file": "Bot 或团队文件",
  "Importing...": "导入中...",

  // RenameDialog
  "Name is required": "名称不能为空",
  "Saving...": "保存中...",

  // ExportDialog
  "Export {{name}}": "导出 {{name}}",
  "Include memory": "包含记忆",
  "MEMORY.md and topic files. Leave off when sharing with someone else.": "MEMORY.md 和主题文件。与他人分享时请勿勾选。",
  "Copy the bot file": "复制 Bot 文件",
  "Building...": "生成中...",
  "Bot file copied": "Bot 文件已复制",
  "{{size}} KB · host, folder, tool grants, secrets and chats aren't included.": "{{size}} KB · 不包含主机、文件夹、工具授权、密钥和聊天。",
  "Create {{name}}": "创建{{name}}",

  // Splash
  "paseo-bots on GitHub": "GitHub 上的 paseo-bots",

  // NewBotDefaults
  "The agent a new bot starts with, whether it starts blank, from a role or from a preset. Change it per bot under Model and Permissions.": "新 Bot 使用的智能体，无论是空白开始、从角色开始还是从预设开始。可在每个 Bot 的“模型”和“权限”中单独修改。",
  Provider: "提供商",
  "Claude when it's ready, otherwise the first ready provider": "就绪时使用 Claude，否则使用第一个就绪的提供商",
  Automatic: "自动",
  Mode: "模式",
  Thinking: "思考",
  "Contact other bots": "联系其他 Bot",
  "Ask first": "先询问",
  Allowed: "允许",
};

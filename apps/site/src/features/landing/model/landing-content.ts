import publicRelease from "../../../../content/public-release.json";

const CLI_INSTALL_UNIX = `curl -fsSL https://raw.githubusercontent.com/lorelum/lorelum/main/install.sh | sh -s -- --version ${publicRelease.cli}`;
const CLI_INSTALL_WINDOWS = `& ([scriptblock]::Create((irm https://raw.githubusercontent.com/lorelum/lorelum/main/install.ps1))) -Version ${publicRelease.cli}`;

export type AgentHostId = "codex" | "omp" | "agy" | "claude" | "cursor" | "workbuddy" | "zcode";

export type CinemaChapterId = "aperture" | "skills" | "review" | "team";

export interface DiffLine {
  readonly kind: "context" | "removed" | "added";
  readonly text: string;
}

export interface HeroScenario {
  readonly id: string;
  readonly query: string;
  readonly score: string;
  readonly relatedChipIds: readonly string[];
  readonly practiceId: string;
  readonly practiceTitle: string;
  readonly practiceStage: string;
  readonly diff: readonly DiffLine[];
  readonly statusNote: string;
}

export interface ChaosChip {
  readonly id: string;
  readonly label: string;
  readonly meta?: string;
  readonly x: number;
  readonly y: number;
  readonly rotate: number;
  readonly depth: 1 | 2 | 3;
}

export interface ApertureRuleCard {
  readonly id: string;
  readonly pack: string;
  readonly shortLabel: string;
  readonly practiceId: string;
  readonly title: string;
  readonly summary: string;
  readonly query: string;
  readonly score: string;
}

export interface AgentCapabilityCard {
  readonly id: "discovery" | "continuity" | "recovery";
  readonly num: string;
  readonly title: string;
  readonly caption: string;
  readonly badge: string;
}

export interface AgentHostSpec {
  readonly id: AgentHostId;
  readonly name: string;
  readonly docSlug: string;
  readonly tier: "primary" | "standard";
}

export interface TrustedCompanyItem {
  readonly id: string;
  readonly name: string;
  readonly logoSrc: string;
  readonly opticalHeight: number;
  readonly textLabel?: string;
}

export interface PackItem {
  readonly id: string;
  readonly name: string;
  readonly featured?: boolean;
  readonly upcoming?: boolean;
  readonly badge?: string;
  readonly tagline: string;
  readonly command?: string;
  readonly ctaLabel?: string;
  readonly href?: string;
}

export interface LandingContent {
  readonly lang: "zh" | "en";
  readonly hero: {
    readonly headlineLine1: string;
    readonly headlineLine2: string;
    readonly subtitle: string;
    readonly primaryCta: string;
    readonly secondaryCta: string;
    readonly secondaryCopied: string;
    readonly agentSetupPrompt: string;
    readonly queryHeaderLabel: string;
    readonly nextQueryPrefix: string;
    readonly carrierCaption: string;
    readonly chaosChips: readonly ChaosChip[];
    readonly scenarios: readonly HeroScenario[];
  };
  readonly trustedBy: {
    readonly label: string;
    readonly companies: readonly TrustedCompanyItem[];
  };
  readonly cinema: {
    readonly chapters: readonly {
      readonly id: CinemaChapterId;
      readonly num: string;
      readonly tabLabel: string;
      readonly title: string;
      readonly subtitle: string;
    }[];
    readonly aperture: {
      readonly libraryLabel: string;
      readonly contextRatioSuffix: string;
      readonly compareStatic: string;
      readonly compareSkill: string;
      readonly cards: readonly ApertureRuleCard[];
    };
    readonly skills: {
      readonly legacyLaneLabel: string;
      readonly legacyWarning: string;
      readonly legacySkills: readonly string[];
      readonly legacyNodes: readonly string[];
      readonly legacyEnd: string;
      readonly legacyMetric: string;
      readonly lorelumEntryLabel: string;
      readonly lorelumBeamLabel: string;
      readonly lorelumHitTitle: string;
      readonly lorelumHitMeta: string;
      readonly lorelumMetric: string;
    };
    readonly review: {
      readonly centerSourceLabel: string;
      readonly centerBadge: string;
      readonly centerTitle: string;
      readonly centerCaption: string;
      readonly codingHeader: string;
      readonly codingStatus: string;
      readonly codingLines: readonly {
        readonly num: number;
        readonly text: string;
        readonly highlight?: boolean;
      }[];
      readonly reviewHeader: string;
      readonly reviewTag: string;
      readonly reviewFootnote: string;
      readonly reviewLines: readonly {
        readonly id: number;
        readonly kind: "removed" | "added" | "context";
        readonly text: string;
        readonly highlight?: boolean;
      }[];
    };
    readonly team: {
      readonly layers: readonly {
        readonly id: "repo" | "org" | "personal";
        readonly scope: string;
        readonly title: string;
        readonly badge: string;
        readonly items?: readonly string[];
      }[];
      readonly collaborators: readonly {
        readonly name: string;
        readonly role: string;
        readonly action: string;
        readonly avatar: string;
        readonly color: string;
      }[];
      readonly evolutionEyebrow: string;
      readonly evolutionTitle: string;
      readonly metrics: readonly {
        readonly value: string;
        readonly label: string;
      }[];
      readonly evolutionPoints: readonly string[];
    };
  };
  readonly agentSection: {
    readonly title: string;
    readonly subtitle: string;
    readonly capabilities: readonly AgentCapabilityCard[];
    readonly hostsHeading: string;
    readonly genericNote: string;
    readonly docsLinkLabel: string;
    readonly hosts: readonly AgentHostSpec[];
  };
  readonly packs: {
    readonly title: string;
    readonly subtitle: string;
    readonly browseAllLabel: string;
    readonly browseAllHref: string;
    readonly copyLabel: string;
    readonly copiedLabel: string;
    readonly items: readonly PackItem[];
  };
  readonly finale: {
    readonly headlineLine1: string;
    readonly headlineLine2: string;
    readonly subtitle: string;
    readonly tabAgent: string;
    readonly tabCli: string;
    readonly agentPromptDisplay: string;
    readonly cliSnippet: string;
    readonly cliInstallUnix: string;
    readonly cliInstallWindows: string;
    readonly primaryCta: string;
    readonly secondaryCta: string;
    readonly footerTagline: string;
    readonly columns: readonly {
      readonly title: string;
      readonly links: readonly {
        readonly label: string;
        readonly href: string;
        readonly external?: boolean;
      }[];
    }[];
  };
}

const zhContent: LandingContent = {
  lang: "zh",
  hero: {
    headlineLine1: "一套工程知识层，",
    headlineLine2: "让每个 Agent 在决策瞬间做对。",
    subtitle: "告别膨胀的规则与失灵的 Skill。一次沉淀，所有编码 Agent 原生共用。",
    primaryCta: "开始使用",
    secondaryCta: "让 Agent 自动配置",
    secondaryCopied: "已复制配置指令",
    agentSetupPrompt:
      "请按 https://lorelum.com/zh/docs/agents.md 为当前环境配置 Lorelum：安装 CLI 和 agentic-coding Pack，为当前宿主接入 Lorelum，并用一次自然语言查询和一次 lore get 验证生效。",
    queryHeaderLabel: "语义按需检索",
    nextQueryPrefix: "下一条",
    carrierCaption: "原生接入主流编码 Agent · 同一套工程经验处处生效",
    chaosChips: [
      { id: "agentsmd", label: "AGENTS.md", meta: "520行", x: 6, y: 7, rotate: -6, depth: 3 },
      { id: "react-state", label: "前端状态指南", x: 52, y: 6, rotate: 5, depth: 2 },
      { id: "react-perf", label: "React 性能规范", x: 4, y: 26, rotate: -3, depth: 3 },
      { id: "payment-arch", label: "支付链路设计", x: 48, y: 24, rotate: 4, depth: 3 },
      { id: "sql-tx", label: "事务与锁约束", x: 8, y: 45, rotate: -7, depth: 2 },
      { id: "auth-sec", label: "鉴权与幂等红线", x: 47, y: 43, rotate: -3, depth: 3 },
      { id: "cr-list", label: "Code Review 清单", x: 5, y: 63, rotate: 5, depth: 3 },
      { id: "postmortem", label: "订单事故复盘", x: 50, y: 62, rotate: 6, depth: 2 },
      { id: "pr-guide", label: "PR 合并规范", x: 10, y: 81, rotate: -4, depth: 2 },
      { id: "team-pack", label: "团队规范库", x: 52, y: 80, rotate: 3, depth: 2 },
    ],
    scenarios: [
      {
        id: "backend-ack",
        query: "扣款前确认了队列消息，如何防丢单？",
        score: "0.94",
        relatedChipIds: ["payment-arch", "sql-tx", "postmortem"],
        practiceId: "backend.align-effects-and-ack",
        practiceTitle: "先落账，再确认消息",
        practiceStage: "design",
        diff: [
          { kind: "removed", text: "- await queue.ack(msg);" },
          { kind: "added", text: "+ await ledger.commit(tx);" },
          { kind: "added", text: "+ await queue.ack(msg);" },
        ],
        statusNote: "按需召回当前决策相关规范 · 零冗余正文",
      },
      {
        id: "react-derived",
        query: "props 派生值存进 state，如何简化？",
        score: "0.96",
        relatedChipIds: ["react-perf", "react-state", "agentsmd"],
        practiceId: "react.derive-during-render",
        practiceTitle: "能从 props 派生，就不存 state",
        practiceStage: "refactor",
        diff: [
          { kind: "removed", text: "- const [sum, setSum] = useState(0);" },
          { kind: "removed", text: "- useEffect(() => setSum(calc(xs)));" },
          { kind: "added", text: "+ const sum = calc(xs);" },
        ],
        statusNote: "精准匹配 React 相关规范 · 无需翻目录",
      },
      {
        id: "cr-subtractive",
        query: "提 PR 前做减法评审，检查多余抽象",
        score: "0.92",
        relatedChipIds: ["cr-list", "pr-guide", "agentsmd"],
        practiceId: "code-review.subtractive",
        practiceTitle: "提交前做减法评审，删掉冗余抽象",
        practiceStage: "review",
        diff: [
          { kind: "removed", text: "- createStrategyFactory(config);" },
          { kind: "added", text: "+ resolveHandler(config.mode);" },
          { kind: "context", text: "  // 仅保留当前需求用到的分支" },
        ],
        statusNote: "CR 时同时带入评审与技术栈相关规范",
      },
      {
        id: "team-webhook",
        query: "新增支付回调，核对验签与幂等边界",
        score: "0.95",
        relatedChipIds: ["auth-sec", "team-pack", "postmortem"],
        practiceId: "team-payments.webhook-idempotency",
        practiceTitle: "验签后再落幂等键，拒绝重复入账",
        practiceStage: "design",
        diff: [
          { kind: "added", text: "+ verifyHmacSignature(req);" },
          { kind: "added", text: "+ await idempotency.claim(id);" },
          { kind: "context", text: "  // 团队共享规范 · 改动即同步" },
        ],
        statusNote: "叠加团队共享安全与幂等规范 · 全员同步",
      },
    ],
  },
  trustedBy: {
    label: "深受来自以下科技与 AI 公司工程师的信赖",
    companies: [
      {
        id: "bytedance",
        name: "字节跳动 ByteDance",
        logoSrc: "/logos/companies/bytedance.svg",
        opticalHeight: 22,
        textLabel: "字节跳动",
      },
      {
        id: "alibaba",
        name: "阿里巴巴 Alibaba",
        logoSrc: "/logos/companies/alibaba.svg",
        opticalHeight: 22,
        textLabel: "阿里巴巴",
      },
      {
        id: "tencent",
        name: "腾讯 Tencent",
        logoSrc: "/logos/companies/tencent.svg",
        opticalHeight: 22,
        textLabel: "腾讯",
      },
      {
        id: "meituan",
        name: "美团 Meituan",
        logoSrc: "/logos/companies/meituan.svg",
        opticalHeight: 23,
        textLabel: "美团",
      },
      {
        id: "xiaohongshu",
        name: "小红书 Xiaohongshu",
        logoSrc: "/logos/companies/xiaohongshu.svg",
        opticalHeight: 22,
      },
      {
        id: "huawei",
        name: "华为 Huawei",
        logoSrc: "/logos/companies/huawei.svg",
        opticalHeight: 23,
        textLabel: "华为",
      },
      {
        id: "minimax",
        name: "MiniMax",
        logoSrc: "/logos/companies/minimax.svg",
        opticalHeight: 22,
        textLabel: "MiniMax",
      },
      {
        id: "converge-ai",
        name: "Converge AI",
        logoSrc: "/logos/companies/converge-ai.svg",
        opticalHeight: 22,
        textLabel: "Converge.AI",
      },
      {
        id: "baidu",
        name: "百度 Baidu",
        logoSrc: "/logos/companies/baidu.svg",
        opticalHeight: 23,
        textLabel: "百度",
      },
      {
        id: "antgroup",
        name: "蚂蚁集团 Ant Group",
        logoSrc: "/logos/companies/antgroup.svg",
        opticalHeight: 23,
        textLabel: "蚂蚁集团",
      },
      {
        id: "deepseek",
        name: "DeepSeek",
        logoSrc: "/logos/companies/deepseek.svg",
        opticalHeight: 22,
        textLabel: "DeepSeek",
      },
    ],
  },
  cinema: {
    chapters: [
      {
        id: "aperture",
        num: "01",
        tabLabel: "海量规则",
        title: "成百上千条规范在库，只加载此刻有用的。",
        subtitle:
          "本地语义按需召回当前任务真正需要的几条规范——比如做 CR 时同时带入评审清单与技术栈标准，告别全量灌入导致遵守率骤降的 AGENTS.md。",
      },
      {
        id: "skills",
        num: "02",
        tabLabel: "替代知识 Skill",
        title: "工具型 Skill 照常用，工程知识交给 Lorelum。",
        subtitle:
          "告别几十个互相冲突的知识型 Skill、多轮翻目录与看运气的触发——一次本地语义直达目标。",
      },
      {
        id: "review",
        num: "03",
        tabLabel: "写审同源",
        title: "写代码与做评审，用同一把尺子。",
        subtitle: "编码前先避坑，评审时直接对标——告别割裂的重型独立 CR 工具，轻量会话内一步到位。",
      },
      {
        id: "team",
        num: "04",
        tabLabel: "团队共享与进化",
        title: "团队知识分层共享，随每次交付持续进化。",
        subtitle:
          "组织基线、仓库约定与个人习惯自然分层；团队随时协同迭代，并持续评测优化每条经验的效果。",
      },
    ],
    aperture: {
      libraryLabel: "成百上千条工程经验库",
      contextRatioSuffix: "按需召回 · 仅加载相关规范",
      compareStatic: "静态全量灌入 → 上下文膨胀、遵守率骤降",
      compareSkill: "知识型 Skill → 多轮翻目录、跨语种易漏",
      cards: [
        {
          id: "scope",
          pack: "agentic-coding",
          shortLabel: "范围控制",
          practiceId: "planning.keep-scope-proportional",
          title: "按风险缩放工作量，不擅自扩 scope",
          summary: "改一行文案不做过度抽象，把交付牢牢锚定在用户目标。",
          query: "需求只是加一个表单项，计划里该不该抽公共抽象？",
          score: "0.93",
        },
        {
          id: "react",
          pack: "react-web-craft",
          shortLabel: "React 派生",
          practiceId: "react.derive-during-render",
          title: "能从 props 派生，就不存 state",
          summary: "消除多余 useEffect 同步与陈旧中间态，渲染期直接计算。",
          query: "表单汇总值靠 useEffect 同步到 state，总是晚一拍",
          score: "0.96",
        },
        {
          id: "sql",
          pack: "backend-engineering",
          shortLabel: "SQL 锁粒度",
          practiceId: "backend.keep-tx-short-and-local",
          title: "不在数据库事务内发起外部 RPC",
          summary: "将第三方调用移出长事务，防止连接池耗尽与锁等待级联。",
          query: "事务里先锁订单行再调支付网关，高峰期连接池打满",
          score: "0.95",
        },
        {
          id: "ack",
          pack: "backend-engineering",
          shortLabel: "消息投递",
          practiceId: "backend.align-effects-and-ack",
          title: "先落账，再确认消息",
          summary: "持久化提交成功后再 ack / offset commit，避免进程退出丢单。",
          query: "扣款前确认了队列消息，进程崩溃如何防丢单？",
          score: "0.94",
        },
        {
          id: "auth",
          pack: "backend-engineering",
          shortLabel: "鉴权边界",
          practiceId: "security.enforce-object-ownership",
          title: "在服务端校验资源归属，不信任客户端 ID",
          summary: "每条写接口都绑定当前主体权限，防止水平越权。",
          query: "更新配置接口直接按 body 里的 userId 查表是否安全？",
          score: "0.97",
        },
        {
          id: "cr",
          pack: "code-review",
          shortLabel: "减法评审",
          practiceId: "code-review.subtractive",
          title: "先删无用改动，再看风格细节",
          summary: "优先剔除多余兜底、死分支与无证据的防御校验。",
          query: "合并前做一次 code review，检查有哪些多余代码可以删掉",
          score: "0.92",
        },
        {
          id: "verify",
          pack: "agentic-coding",
          shortLabel: "证据验收",
          practiceId: "verification.match-claims-to-evidence",
          title: "交付结论只覆盖真正验证过的路径",
          summary: "区分单测、真实路径与未测缺口，不把局部通过说成全量完成。",
          query: "表单单测全绿了，还没测后端持久化，能宣布完成吗？",
          score: "0.95",
        },
      ],
    },
    skills: {
      legacyLaneLabel: "传统知识型 Skill",
      legacyWarning: "多轮翻找 · 带入无关正文 · 跨语种易漏",
      legacySkills: ["React Rules", "Next.js Guide", "SQL Style", "PR Checklist", "+20 Skills"],
      legacyNodes: ["SKILL.md", "读目录索引", "翻 ref-1.md", "翻 ref-2.md"],
      legacyEnd: "仍可能跳过不触发",
      legacyMetric: "4+ 轮工具调用 · ~6.2k 无关 tokens",
      lorelumEntryLabel: "1 个轻入口",
      lorelumBeamLabel: "一次本地语义直达 · 中英跨语种 · 0 翻目录",
      lorelumHitTitle: "精准命中组件与架构规范",
      lorelumHitMeta: "react-web-craft · 原生插件稳定触发",
      lorelumMetric: "1 次查询直达 · ~380 tokens",
    },
    review: {
      centerSourceLabel: "team-backend · 同源规范",
      centerBadge: "团队同步生效",
      centerTitle: "先落账，再确认消息",
      centerCaption: "1 份 Practice · 编码与评审共用",
      codingHeader: "写代码 · 提前防坑",
      codingStatus: "实现前已按规范避坑",
      codingLines: [
        { num: 1, text: "async function handle(msg: Message) {" },
        { num: 2, text: "  const payment = parse(msg);" },
        { num: 3, text: "  await ledger.commitPayment(payment);", highlight: true },
        { num: 4, text: "  await queue.ack(msg);" },
        { num: 5, text: "}" },
      ],
      reviewHeader: "Code Review · 同源对标",
      reviewTag: "backend.align-effects-and-ack",
      reviewFootnote: "轻量同会话完成审查 · 无需重型独立 CR 工具",
      reviewLines: [
        {
          id: 1,
          kind: "removed",
          text: "- await queue.ack(msg); // 扣款前提前确认",
          highlight: true,
        },
        { id: 2, kind: "added", text: "+ await ledger.commitPayment(payment);", highlight: true },
        { id: 3, kind: "added", text: "+ await queue.ack(msg);", highlight: true },
      ],
    },
    team: {
      layers: [
        {
          id: "repo",
          scope: "仓库局部规范",
          title: "payments-service",
          badge: "随仓同步 · 实时生效",
          items: ["支付幂等红线", "回调验签边界", "订单回滚约定"],
        },
        {
          id: "org",
          scope: "组织共享知识库",
          title: "Engineering Standards",
          badge: "跨团队统一基线",
        },
        {
          id: "personal",
          scope: "个人工程习惯",
          title: "Personal Workflow",
          badge: "跨项目自动跟随",
        },
      ],
      collaborators: [
        {
          name: "Sarah",
          role: "Staff Engineer",
          action: "更新支付重试规范",
          avatar: "/images/avatars/sarah.jpg",
          color: "#168263",
        },
        {
          name: "Alex",
          role: "Tech Lead",
          action: "同步 PR #142 复盘经验",
          avatar: "/images/avatars/alex.jpg",
          color: "#2563EB",
        },
      ],
      evolutionEyebrow: "持续评测与演进",
      evolutionTitle: "不是死文档，而是越用越准的活知识库",
      metrics: [
        { value: "94%", label: "关键决策命中率" },
        { value: "1 次修改", label: "全团队 Agent 同步生效" },
      ],
      evolutionPoints: [
        "团队随时增改规范，clone 或拉取后全员立即对齐",
        "支持持续评测每条经验的召回与采纳效果，淘汰无效规则",
        "把线上事故与 Code Review 复盘直接沉淀为下次防坑能力",
      ],
    },
  },
  agentSection: {
    title: "原生融进主流编码 Agent，把经验织进每个工作环节。",
    subtitle:
      "不只是一个命令行工具——通过各宿主原生插件，把知识发现、子 Agent 交接和长会话记忆无缝接入工作流。",
    capabilities: [
      {
        id: "discovery",
        num: "01",
        title: "启动即感知，零正文负担",
        caption: "会话启动自动带入精简 Pack 目录，只在遇到决策点时精准按需读取正文。",
        badge: "SessionStart",
      },
      {
        id: "continuity",
        num: "02",
        title: "多 Agent 协作，标准不走样",
        caption: "主会话查过的关键规范自动透传给子 Agent，拆解并行任务也守住同一套底线。",
        badge: "Subagent Handoff",
      },
      {
        id: "recovery",
        num: "03",
        title: "长会话压缩，关键规范不失忆",
        caption: "上下文 compact 压缩后自动找回已读经验，并提醒待核对的关键步骤。",
        badge: "Compact & Todo",
      },
    ],
    hostsHeading: "原生插件支持 7 大主流编码 Agent",
    genericNote: "另有通用 Skill，可适配任意支持命令行的编码 Agent",
    docsLinkLabel: "查看完整宿主接入指南",
    hosts: [
      { id: "codex", name: "Codex", docSlug: "codex", tier: "primary" },
      { id: "omp", name: "Oh-My-Pi", docSlug: "omp", tier: "primary" },
      { id: "agy", name: "Antigravity", docSlug: "agy", tier: "primary" },
      { id: "claude", name: "Claude Code", docSlug: "claude", tier: "primary" },
      { id: "cursor", name: "Cursor", docSlug: "cursor", tier: "standard" },
      { id: "workbuddy", name: "WorkBuddy", docSlug: "workbuddy", tier: "standard" },
      { id: "zcode", name: "ZCode", docSlug: "zcode", tier: "standard" },
    ],
  },
  packs: {
    title: "装上就能用的工程经验。",
    subtitle:
      "从深度沉淀的官方精选 Pack 起步，叠加团队私有规范，并在建设中的开放 Pack 市场发现更多技术栈最佳实践。",
    browseAllLabel: "浏览全部官方 Pack",
    browseAllHref: "https://github.com/lorelum/lorelum-packs",
    copyLabel: "复制",
    copiedLabel: "已复制",
    items: [
      {
        id: "agentic-coding",
        name: "agentic-coding",
        featured: true,
        badge: "官方核心起点",
        tagline:
          "沉淀自大量真实 AI 协作研发的完整方法论：需求拆解、范围边界、克制设计、排障取证与诚实验收。",
        command: "lore pack install agentic-coding",
      },
      {
        id: "code-review",
        name: "code-review",
        tagline: "减法评审、前后端真实缺陷核查与提交前自审方法论。",
        command: "lore pack install code-review",
      },
      {
        id: "backend-engineering",
        name: "backend-engineering",
        tagline: "API 鉴权边界、事务与锁粒度、幂等键与消息投递一致性。",
        command: "lore pack install backend-engineering",
      },
      {
        id: "react-web-craft",
        name: "react-web-craft",
        tagline: "渲染期派生、零冗余 Effect、组件边界与现代 Web 交互质感。",
        command: "lore pack install react-web-craft",
      },
      {
        id: "pack-marketplace",
        name: "开放 Pack 市场",
        upcoming: true,
        badge: "建设中 · 类 skills.sh",
        tagline: "按语言与框架发现社区精选 Pack，与团队仓库规范自由组合。",
        ctaLabel: "探索官方 Pack 目录",
        href: "https://github.com/lorelum/lorelum-packs",
      },
    ],
  },
  finale: {
    headlineLine1: "让好经验，",
    headlineLine2: "在需要时发光。",
    subtitle: "开源、全本地运行，2 分钟接入你正在用的编码 Agent。",
    tabAgent: "让 Agent 自动配置",
    tabCli: "手动 CLI",
    agentPromptDisplay: "按 https://lorelum.com/zh/docs/agents.md 配置 Lorelum 并验证生效",
    cliSnippet: CLI_INSTALL_UNIX,
    cliInstallUnix: CLI_INSTALL_UNIX,
    cliInstallWindows: CLI_INSTALL_WINDOWS,
    primaryCta: "阅读快速开始",
    secondaryCta: "GitHub 开源仓库",
    footerTagline: "Apache-2.0 开源 · Public Alpha",
    columns: [
      {
        title: "文档",
        links: [
          { label: "快速开始", href: "/zh/docs/quickstart" },
          { label: "为什么需要 Lorelum", href: "/zh/docs/why-lorelum" },
          { label: "接入 Agent", href: "/zh/docs/agent-setup" },
          { label: "CLI 参考", href: "/zh/docs/cli" },
        ],
      },
      {
        title: "Pack 生态",
        links: [
          { label: "安装与管理 Pack", href: "/zh/docs/packs" },
          { label: "团队仓库共享", href: "/zh/docs/packs#仓库内自动加载的-pack" },
          { label: "创建 Pack", href: "/zh/docs/create-pack" },
          {
            label: "官方 Pack 目录",
            href: "https://github.com/lorelum/lorelum-packs",
            external: true,
          },
        ],
      },
      {
        title: "支持宿主",
        links: [
          { label: "Codex", href: "/zh/docs/codex" },
          { label: "Oh-My-Pi", href: "/zh/docs/omp" },
          { label: "Antigravity", href: "/zh/docs/agy" },
          { label: "更多 Agent", href: "/zh/docs/agent-setup" },
        ],
      },
      {
        title: "社区",
        links: [
          { label: "开发者博客", href: "/zh/blog" },
          { label: "GitHub", href: "https://github.com/lorelum/lorelum", external: true },
          {
            label: "Discussions",
            href: "https://github.com/lorelum/lorelum/discussions",
            external: true,
          },
          {
            label: "更新日志",
            href: "https://github.com/lorelum/lorelum/releases",
            external: true,
          },
        ],
      },
    ],
  },
};

const enContent: LandingContent = {
  lang: "en",
  hero: {
    headlineLine1: "One Knowledge Layer.",
    headlineLine2: "Every Coding Agent.",
    subtitle:
      "Leave bloated rule files and colliding Skills behind. Curate once, serve natively across every coding agent.",
    primaryCta: "Get Started",
    secondaryCta: "Let Your Agent Set It Up",
    secondaryCopied: "Setup prompt copied",
    agentSetupPrompt:
      "Follow https://lorelum.com/en/docs/agents.md to set up Lorelum here: install the CLI and the agentic-coding Pack, connect Lorelum for this host, and verify with one natural-language query and one full lore get.",
    queryHeaderLabel: "On-demand semantic retrieval",
    nextQueryPrefix: "Next",
    carrierCaption: "Native across your coding agents · One engineering layer everywhere",
    chaosChips: [
      { id: "agentsmd", label: "AGENTS.md", meta: "520L", x: 1, y: 6, rotate: -5, depth: 3 },
      { id: "react-state", label: "State Guidelines", x: 56, y: 12, rotate: 4, depth: 2 },
      { id: "react-perf", label: "React Perf Rules", x: 3, y: 26, rotate: -3, depth: 3 },
      { id: "payment-arch", label: "Payment Design", x: 54, y: 29, rotate: 4, depth: 3 },
      { id: "sql-tx", label: "TX & Lock Rules", x: 4, y: 46, rotate: -6, depth: 2 },
      { id: "auth-sec", label: "Auth Boundaries", x: 50, y: 48, rotate: -2, depth: 3 },
      { id: "cr-list", label: "CR Checklist", x: 4, y: 64, rotate: 5, depth: 3 },
      { id: "postmortem", label: "Postmortems", x: 54, y: 66, rotate: 5, depth: 2 },
      { id: "pr-guide", label: "PR Standards", x: 6, y: 82, rotate: -4, depth: 2 },
      { id: "team-pack", label: "Team Standards", x: 53, y: 83, rotate: 3, depth: 2 },
    ],
    scenarios: [
      {
        id: "backend-ack",
        query: "Worker acks queue msg before commit",
        score: "0.94",
        relatedChipIds: ["payment-arch", "sql-tx", "postmortem"],
        practiceId: "backend.align-effects-and-ack",
        practiceTitle: "Commit Effects Before Ack",
        practiceStage: "design",
        diff: [
          { kind: "removed", text: "- await queue.ack(msg);" },
          { kind: "added", text: "+ await ledger.commit(tx);" },
          { kind: "added", text: "+ await queue.ack(msg);" },
        ],
        statusNote: "Loads only Practices relevant to this step",
      },
      {
        id: "react-derived",
        query: "Derived props stored in state via effect",
        score: "0.96",
        relatedChipIds: ["react-perf", "react-state", "agentsmd"],
        practiceId: "react.derive-during-render",
        practiceTitle: "Derive State During Render",
        practiceStage: "refactor",
        diff: [
          { kind: "removed", text: "- const [sum, setSum] = useState(0);" },
          { kind: "removed", text: "- useEffect(() => setSum(calc(xs)));" },
          { kind: "added", text: "+ const sum = calc(xs);" },
        ],
        statusNote: "Matches relevant React rules — zero traversal",
      },
      {
        id: "cr-subtractive",
        query: "Pre-PR review: cut unrequested abstractions",
        score: "0.92",
        relatedChipIds: ["cr-list", "pr-guide", "agentsmd"],
        practiceId: "code-review.subtractive",
        practiceTitle: "Subtractive Pre-PR Review",
        practiceStage: "review",
        diff: [
          { kind: "removed", text: "- createStrategyFactory(config);" },
          { kind: "added", text: "+ resolveHandler(config.mode);" },
          { kind: "context", text: "  // Keep only branches in scope" },
        ],
        statusNote: "Loads review criteria + matching stack rules",
      },
      {
        id: "team-webhook",
        query: "Payment webhook: verify auth & idempotency",
        score: "0.95",
        relatedChipIds: ["auth-sec", "team-pack", "postmortem"],
        practiceId: "team-payments.webhook-idempotency",
        practiceTitle: "Verify Signature & Idempotency",
        practiceStage: "design",
        diff: [
          { kind: "added", text: "+ verifyHmacSignature(req);" },
          { kind: "added", text: "+ await idempotency.claim(id);" },
          { kind: "context", text: "  // Shared team rule · synced live" },
        ],
        statusNote: "Layers shared team security & idempotency",
      },
    ],
  },
  trustedBy: {
    label: "Trusted by engineers from leading tech & AI teams",
    companies: [
      {
        id: "bytedance",
        name: "ByteDance",
        logoSrc: "/logos/companies/bytedance.svg",
        opticalHeight: 22,
        textLabel: "ByteDance",
      },
      {
        id: "alibaba",
        name: "Alibaba",
        logoSrc: "/logos/companies/alibaba.svg",
        opticalHeight: 22,
        textLabel: "Alibaba",
      },
      {
        id: "tencent",
        name: "Tencent",
        logoSrc: "/logos/companies/tencent.svg",
        opticalHeight: 22,
        textLabel: "Tencent",
      },
      {
        id: "meituan",
        name: "Meituan",
        logoSrc: "/logos/companies/meituan.svg",
        opticalHeight: 23,
        textLabel: "Meituan",
      },
      {
        id: "xiaohongshu",
        name: "Xiaohongshu",
        logoSrc: "/logos/companies/xiaohongshu.svg",
        opticalHeight: 22,
      },
      {
        id: "huawei",
        name: "Huawei",
        logoSrc: "/logos/companies/huawei.svg",
        opticalHeight: 23,
        textLabel: "HUAWEI",
      },
      {
        id: "minimax",
        name: "MiniMax",
        logoSrc: "/logos/companies/minimax.svg",
        opticalHeight: 22,
        textLabel: "MiniMax",
      },
      {
        id: "converge-ai",
        name: "Converge AI",
        logoSrc: "/logos/companies/converge-ai.svg",
        opticalHeight: 22,
        textLabel: "Converge.AI",
      },
      {
        id: "baidu",
        name: "Baidu",
        logoSrc: "/logos/companies/baidu.svg",
        opticalHeight: 23,
        textLabel: "Baidu",
      },
      {
        id: "antgroup",
        name: "Ant Group",
        logoSrc: "/logos/companies/antgroup.svg",
        opticalHeight: 23,
        textLabel: "Ant Group",
      },
      {
        id: "deepseek",
        name: "DeepSeek",
        logoSrc: "/logos/companies/deepseek.svg",
        opticalHeight: 22,
        textLabel: "DeepSeek",
      },
    ],
  },
  cinema: {
    chapters: [
      {
        id: "aperture",
        num: "01",
        tabLabel: "Relevant Recall",
        title: "Hundreds of rules on disk. Only relevant ones load.",
        subtitle:
          "Local semantic retrieval loads just the Practices that fit the moment—such as pairing CR checklists with matching stack rules—without dumping everything into context.",
      },
      {
        id: "skills",
        num: "02",
        tabLabel: "Replace Knowledge Skills",
        title: "Keep tool Skills. Move knowledge to Lorelum.",
        subtitle:
          "No colliding knowledge Skills, multi-hop file browsing, or fingers-crossed triggers—one semantic query lands straight on target.",
      },
      {
        id: "review",
        num: "03",
        tabLabel: "Code & Review Unified",
        title: "Write code and review PRs by the same standard.",
        subtitle:
          "Prevent mistakes before writing a line and verify diffs against the exact same Practice—lightweight and inside your session.",
      },
      {
        id: "team",
        num: "04",
        tabLabel: "Layered Team Evolution",
        title: "Team knowledge, layered and continuously improving.",
        subtitle:
          "Organization baselines, repo rules, and personal workflows layer naturally—synced live across teammates and measured over time.",
      },
    ],
    aperture: {
      libraryLabel: "Hundreds & Thousands of Practices",
      contextRatioSuffix: "On-demand · Relevant only",
      compareStatic: "Static rule dumps → bloated context, lower adherence",
      compareSkill: "Knowledge Skills → multi-hop & missed triggers",
      cards: [
        {
          id: "scope",
          pack: "agentic-coding",
          shortLabel: "Scope Control",
          practiceId: "planning.keep-scope-proportional",
          title: "Keep Scope Proportional to Risk",
          summary: "Do not over-abstract a one-line change; anchor effort strictly to user intent.",
          query: "Just adding one form field — should I build a shared abstraction?",
          score: "0.93",
        },
        {
          id: "react",
          pack: "react-web-craft",
          shortLabel: "React Derived",
          practiceId: "react.derive-during-render",
          title: "Derive State During Render",
          summary: "Eliminate stale intermediate state and unnecessary useEffect sync loops.",
          query: "Form total synced via useEffect lags behind",
          score: "0.96",
        },
        {
          id: "sql",
          pack: "backend-engineering",
          shortLabel: "SQL Locks",
          practiceId: "backend.keep-tx-short-and-local",
          title: "Never Issue External RPCs Inside a DB Transaction",
          summary: "Move third-party calls outside long transactions to prevent pool exhaustion.",
          query: "Locking order row before calling payment gateway exhausts DB pool",
          score: "0.95",
        },
        {
          id: "ack",
          pack: "backend-engineering",
          shortLabel: "Message Ack",
          practiceId: "backend.align-effects-and-ack",
          title: "Commit Durable Effects Before Ack",
          summary: "Persist state before acking messages so crashes never drop paid orders.",
          query: "Order worker acks queue message before payment commits",
          score: "0.94",
        },
        {
          id: "auth",
          pack: "backend-engineering",
          shortLabel: "Auth Boundary",
          practiceId: "security.enforce-object-ownership",
          title: "Enforce Resource Ownership Server-Side",
          summary: "Bind every write endpoint to the authenticated principal, never client IDs.",
          query: "Is querying by userId from request body safe on update endpoint?",
          score: "0.97",
        },
        {
          id: "cr",
          pack: "code-review",
          shortLabel: "Subtractive CR",
          practiceId: "code-review.subtractive",
          title: "Cut Unnecessary Code Before Polishing Style",
          summary:
            "Remove dead branches, speculative fallbacks, and unrequested abstractions first.",
          query: "Run a subtractive pre-merge review for unnecessary code",
          score: "0.92",
        },
        {
          id: "verify",
          pack: "agentic-coding",
          shortLabel: "Evidence Check",
          practiceId: "verification.match-claims-to-evidence",
          title: "Match Delivery Claims Strictly to Evidence",
          summary:
            "Separate unit checks from real end-to-end verification and state untested gaps.",
          query: "Unit tests pass but DB persistence isn't verified yet — done?",
          score: "0.95",
        },
      ],
    },
    skills: {
      legacyLaneLabel: "Traditional Knowledge Skills",
      legacyWarning: "Multi-hop browsing · context bloat · cross-language misses",
      legacySkills: ["React Rules", "Next.js Guide", "SQL Style", "PR Checklist", "+20 Skills"],
      legacyNodes: ["SKILL.md", "Read index", "Open ref-1.md", "Open ref-2.md"],
      legacyEnd: "Still risks skipping silently",
      legacyMetric: "4+ tool turns · ~6.2k irrelevant tokens",
      lorelumEntryLabel: "1 thin entry",
      lorelumBeamLabel: "One local semantic hit · bilingual · 0 file hopping",
      lorelumHitTitle: "Hits exact component & architecture rules",
      lorelumHitMeta: "react-web-craft · native host trigger",
      lorelumMetric: "1 direct lookup · ~380 tokens",
    },
    review: {
      centerSourceLabel: "team-backend · Single Source",
      centerBadge: "Synced across team",
      centerTitle: "Commit Durable Effects Before Ack",
      centerCaption: "1 Practice · Shared by coding & review",
      codingHeader: "Coding · Prevent early",
      codingStatus: "Pitfall avoided before implementation",
      codingLines: [
        { num: 1, text: "async function handle(msg: Message) {" },
        { num: 2, text: "  const payment = parse(msg);" },
        { num: 3, text: "  await ledger.commitPayment(payment);", highlight: true },
        { num: 4, text: "  await queue.ack(msg);" },
        { num: 5, text: "}" },
      ],
      reviewHeader: "Code Review · Same yardstick",
      reviewTag: "backend.align-effects-and-ack",
      reviewFootnote: "Lightweight in-session review · No heavy standalone CR pipeline",
      reviewLines: [
        {
          id: 1,
          kind: "removed",
          text: "- await queue.ack(msg); // acked early",
          highlight: true,
        },
        { id: 2, kind: "added", text: "+ await ledger.commitPayment(payment);", highlight: true },
        { id: 3, kind: "added", text: "+ await queue.ack(msg);", highlight: true },
      ],
    },
    team: {
      layers: [
        {
          id: "repo",
          scope: "Repository Rules",
          title: "payments-service",
          badge: "Synced via Git · Instant",
          items: ["Payment idempotency", "Webhook signature check", "Order rollback policy"],
        },
        {
          id: "org",
          scope: "Organization Library",
          title: "Engineering Standards",
          badge: "Shared across all repos",
        },
        {
          id: "personal",
          scope: "Personal Workflow",
          title: "Personal Packs",
          badge: "Follows you everywhere",
        },
      ],
      collaborators: [
        {
          name: "Sarah",
          role: "Staff Engineer",
          action: "Updated retry policy",
          avatar: "/images/avatars/sarah.jpg",
          color: "#168263",
        },
        {
          name: "Alex",
          role: "Tech Lead",
          action: "Merged PR #142 lessons",
          avatar: "/images/avatars/alex.jpg",
          color: "#2563EB",
        },
      ],
      evolutionEyebrow: "Eval & Continuous Improvement",
      evolutionTitle: "Not a static doc folder — a living knowledge system",
      metrics: [
        { value: "94%", label: "Decision hit rate" },
        { value: "1 Edit", label: "Synced across every agent" },
      ],
      evolutionPoints: [
        "Update a rule once and every teammate's agent picks it up immediately",
        "Measure retrieval hits and adoption so weak rules get refined or pruned",
        "Turn incidents and PR reviews straight into reusable prevention",
      ],
    },
  },
  agentSection: {
    title: "Native across coding agents. Woven into every step.",
    subtitle:
      "More than a CLI — official host plugins integrate discovery, subagent continuity, and long-session memory right into your workflow.",
    capabilities: [
      {
        id: "discovery",
        num: "01",
        title: "Instant discovery, zero context bloat",
        caption:
          "Sessions start with a compact Pack Catalog and pull full Practice bodies only at decision points.",
        badge: "SessionStart",
      },
      {
        id: "continuity",
        num: "02",
        title: "Seamless subagent continuity",
        caption:
          "Practices already read in the main session carry over to subagents so parallel work stays aligned.",
        badge: "Subagent Handoff",
      },
      {
        id: "recovery",
        num: "03",
        title: "Survives context compaction",
        caption:
          "Key Practices refresh automatically after compact and remind pending verification steps.",
        badge: "Compact & Todo",
      },
    ],
    hostsHeading: "Native plugins for 7 leading coding agents",
    genericNote: "Plus a portable Skill for any CLI-capable coding agent",
    docsLinkLabel: "View host setup guides",
    hosts: [
      { id: "codex", name: "Codex", docSlug: "codex", tier: "primary" },
      { id: "omp", name: "Oh-My-Pi", docSlug: "omp", tier: "primary" },
      { id: "agy", name: "Antigravity", docSlug: "agy", tier: "primary" },
      { id: "claude", name: "Claude Code", docSlug: "claude", tier: "primary" },
      { id: "cursor", name: "Cursor", docSlug: "cursor", tier: "standard" },
      { id: "workbuddy", name: "WorkBuddy", docSlug: "workbuddy", tier: "standard" },
      { id: "zcode", name: "ZCode", docSlug: "zcode", tier: "standard" },
    ],
  },
  packs: {
    title: "Battle-tested engineering experience, ready to install.",
    subtitle:
      "Start with curated official Packs, layer your team's private standards, and explore community stacks in the upcoming Pack Marketplace.",
    browseAllLabel: "Browse all official Packs",
    browseAllHref: "https://github.com/lorelum/lorelum-packs",
    copyLabel: "Copy",
    copiedLabel: "Copied",
    items: [
      {
        id: "agentic-coding",
        name: "agentic-coding",
        featured: true,
        badge: "Official Core Pack",
        tagline:
          "Distilled from real AI-native engineering: scope control, architecture restraint, root-cause debugging, and evidence-backed delivery.",
        command: "lore pack install agentic-coding",
      },
      {
        id: "code-review",
        name: "code-review",
        tagline: "Subtractive review, real backend/frontend defect audits, and pre-PR self-checks.",
        command: "lore pack install code-review",
      },
      {
        id: "backend-engineering",
        name: "backend-engineering",
        tagline:
          "Auth boundaries, transaction & lock discipline, idempotency, and durable message acks.",
        command: "lore pack install backend-engineering",
      },
      {
        id: "react-web-craft",
        name: "react-web-craft",
        tagline:
          "Render-time derivation, zero redundant effects, component boundaries, and web polish.",
        command: "lore pack install react-web-craft",
      },
      {
        id: "pack-marketplace",
        name: "Open Pack Marketplace",
        upcoming: true,
        badge: "In development · skills.sh-like",
        tagline:
          "Discover community-curated Packs by language and stack alongside your team's private rules.",
        ctaLabel: "Explore official Pack catalog",
        href: "https://github.com/lorelum/lorelum-packs",
      },
    ],
  },
  finale: {
    headlineLine1: "Turn hard-won experience",
    headlineLine2: "into light.",
    subtitle: "Open source, local-first, connected to your coding agent in two minutes.",
    tabAgent: "Agent Setup",
    tabCli: "Manual CLI",
    agentPromptDisplay: "Set up Lorelum via https://lorelum.com/en/docs/agents.md",
    cliSnippet: CLI_INSTALL_UNIX,
    cliInstallUnix: CLI_INSTALL_UNIX,
    cliInstallWindows: CLI_INSTALL_WINDOWS,
    primaryCta: "Read Quickstart",
    secondaryCta: "View on GitHub",
    footerTagline: "Apache-2.0 Open Source · Public Alpha",
    columns: [
      {
        title: "Docs",
        links: [
          { label: "Quickstart", href: "/en/docs/quickstart" },
          { label: "Why Lorelum", href: "/en/docs/why-lorelum" },
          { label: "Agent Setup", href: "/en/docs/agent-setup" },
          { label: "CLI Reference", href: "/en/docs/cli" },
        ],
      },
      {
        title: "Pack Ecosystem",
        links: [
          { label: "Install & Manage Packs", href: "/en/docs/packs" },
          { label: "Shared Repo Packs", href: "/en/docs/packs#project-packs-in-a-repository" },
          { label: "Create a Pack", href: "/en/docs/create-pack" },
          {
            label: "Official Pack Catalog",
            href: "https://github.com/lorelum/lorelum-packs",
            external: true,
          },
        ],
      },
      {
        title: "Supported Hosts",
        links: [
          { label: "Codex", href: "/en/docs/codex" },
          { label: "Oh-My-Pi", href: "/en/docs/omp" },
          { label: "Antigravity", href: "/en/docs/agy" },
          { label: "More Agents", href: "/en/docs/agent-setup" },
        ],
      },
      {
        title: "Community",
        links: [
          { label: "Developer Blog", href: "/en/blog" },
          { label: "GitHub", href: "https://github.com/lorelum/lorelum", external: true },
          {
            label: "Discussions",
            href: "https://github.com/lorelum/lorelum/discussions",
            external: true,
          },
          {
            label: "Releases",
            href: "https://github.com/lorelum/lorelum/releases",
            external: true,
          },
        ],
      },
    ],
  },
};

export const landingI18nResources = {
  zh: { landing: zhContent },
  en: { landing: enContent },
} as const;

export function getLandingContent(lang: string): LandingContent {
  return lang === "zh" ? zhContent : enContent;
}

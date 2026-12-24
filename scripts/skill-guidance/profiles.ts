export interface GuidanceProfile {
  readonly description: string;
  readonly catalog: string;
  readonly todo?: string;
}

const sharedCatalog =
  "Reuse any usable Pack Catalog already in context instead of rerunning `lore pack list --details`. If no usable Catalog is in context and you need to discover installed Packs, run `lore pack list --details` once and reuse it. Do not list Packs merely because a task started or when you already have an exact Practice ID.";

const subagentManagedCatalog =
  "Reuse any usable Pack Catalog already in context instead of rerunning `lore pack list --details`. In subagents, do not list Packs just because no Catalog is present; run `lore pack list --details` once only when your assigned task needs Pack discovery.";

const genericDescription =
  "Read this Skill first whenever installed Lorelum Knowledge Packs may apply, or before non-trivial work such as reviewing, designing, implementing, debugging, or writing.";

const catalogLead =
  "Read this Skill first whenever the user's request matches any Pack in the Lorelum Pack Catalog (including Packs that name a starting `lore get` ID), or before non-trivial work such as reviewing, designing, implementing, debugging, or writing";

const injectedCatalogDescription = `${catalogLead}.`;
const commandDescription = `${catalogLead}, or when invoked via /lore.`;

export const guidanceProfiles = {
  generic: {
    description: genericDescription,
    catalog: sharedCatalog,
  },
  agy: {
    description: injectedCatalogDescription,
    catalog: subagentManagedCatalog,
  },
  claude: {
    description: injectedCatalogDescription,
    catalog: sharedCatalog,
  },
  codex: {
    description: injectedCatalogDescription,
    catalog: sharedCatalog,
  },
  cursor: {
    description: commandDescription,
    catalog: sharedCatalog,
  },
  dsh: {
    description: injectedCatalogDescription,
    catalog: subagentManagedCatalog,
  },
  omp: {
    description: `${catalogLead}, or when recording lookup reminders in an omp todo.`,
    catalog: subagentManagedCatalog,
    todo: 'In omp, record deferred lookups on a todo step as `[query: specific question]` or `[get: exact.practice.id]`. Execute a pending reminder by its displayed ID as a standalone foreground Bash command with no redirects or chaining: `lore query "specific question" --todo P1` or `lore get exact.practice.id --todo P2`. If a reminder no longer applies, run `lore reminder dismiss P2` instead of looking it up; do not rerun a settled ID as an unbound lookup.',
  },
  workbuddy: {
    description: commandDescription,
    catalog: sharedCatalog,
  },
  zcode: {
    description: commandDescription,
    catalog: sharedCatalog,
  },
} as const satisfies Readonly<Record<string, GuidanceProfile>>;

export type GuidanceProfiles = Readonly<Record<string, GuidanceProfile>>;

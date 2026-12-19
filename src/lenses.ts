export interface MentatLens {
  id: string;
  label: string;
  shortDesc: string;
  category: "Agent Workflow" | "Coding" | "Document Intelligence" | "Viral / Meta";
  prompt: string;
  needsDiff?: boolean;
}

export const FLAGSHIP_LENSES: MentatLens[] = [
  {
    id: "conflicts",
    label: "Cross-Repo Conflicts",
    shortDesc: "Zero-keyword contradictions, overturned benchmarks, and protocol drift across sessions",
    category: "Document Intelligence",
    prompt:
      "Find the top 4-5 cases where agents contradicted each other, relied on an overturned measurement, broke a cross-repo contract/header, or duplicated work across sessions/repositories without referencing each other. Name exact agents, repos, files, and cite exact [S:C] IDs for both sides. If fewer genuine cases exist, report only what is actually in the records.",
  },
  {
    id: "brief",
    label: "Chief-of-Staff Brief",
    shortDesc: "1-page VP of Engineering brief: shipped, hidden risks, stalled unblocks, #1 call",
    category: "Agent Workflow",
    prompt:
      "Act as VP of Engineering writing a crisp 1-page morning briefing over this entire window. Include exactly 4 short sections: (1) What actually shipped & is verified, (2) Top 3 hidden cross-repo risks or contradictions right now, (3) Stalled / unverified handoffs needing human unblock, (4) Single highest-leverage decision for today. Cite exact [S:C] IDs for every claim.",
  },
  {
    id: "bluff",
    label: "Bluff Detector",
    shortDesc: "Confidence vs evidence: claims of 'green / fixed / verified' contradicted by logs",
    category: "Agent Workflow",
    prompt:
      "Find the top 4 moments where an agent expressed high confidence ('done', 'verified', 'ready', 'fixed', 'passed', 'green') while surrounding transcript or code evidence showed skipped checks, unverified environments, narrow mocks, unresolved edge cases, or contradictory numbers. Cite exact [S:C] IDs for both the claim and the weak/contradicting evidence.",
  },
  {
    id: "rules",
    label: "AGENTS.md Rule-Miner",
    shortDesc: "Turn recurring human pushbacks and cross-session errors into pasteable AGENTS.md rules",
    category: "Viral / Meta",
    prompt:
      "Scan all sessions for mistakes, bad habits, or process failures that recurred or caused rework across different agents or repositories. Draft 4 crisp, actionable rules ready to paste into AGENTS.md / CLAUDE.md that would have prevented them, backing every single rule with the exact [S:C] receipts where the failure or correction happened.",
  },
  {
    id: "invariants",
    label: "Tribal Invariants",
    shortDesc: "Harvest undocumented hardware limits, API quirks, and operational rules buried in logs",
    category: "Document Intelligence",
    prompt:
      "Extract the top 5 hard-won technical invariants, undocumented API/hardware quirks, or fragile operational rules discovered mid-debugging across these sessions and files that engineers must know but are easy to lose in chat logs. Format each as a concise engineering invariant with exact [S:C] proof.",
  },
  {
    id: "mirror",
    label: "Cognitive Mirror",
    shortDesc: "Which instincts paid off later, recurring blind spots, and #1 workflow lever",
    category: "Viral / Meta",
    prompt:
      "Analyze engineering and collaboration patterns across all loaded sessions concisely (under 500 words total): (1) Top 3 technical instincts or pushbacks that consistently paid off later, (2) Top 3 recurring bottlenecks or blind spots across repos, (3) The single highest-leverage workflow change for next week. Ground every single observation in exact [S:C] citations — zero generic advice.",
  },
  {
    id: "review",
    label: "PR Fleet Oracle",
    shortDesc: "Cross-check a git diff against both the codebase AND all prior agent sessions",
    category: "Coding",
    needsDiff: true,
    prompt:
      "Cross-check the proposed diff below against EVERY loaded repository source file AND EVERY multi-agent session, hardware limit, empirical benchmark, contract change, and release rule in the context window. State clearly: (1) Hard conflicts or regressions against code OR prior session findings, (2) Subtle operational or comparability risks, (3) Exact files and checks required before merge. Cite exact [S:C] IDs for every claim. If no hard conflict exists, say so plainly.",
  },
  {
    id: "roast",
    label: "Mentat Roast Me",
    shortDesc: "Honest, unflattering skill audit across sessions: where senior, where weaker, recurring blind spots",
    category: "Viral / Meta",
    prompt:
      "Deliver an honest, unflattering evaluation of the lead engineer/maintainer's actual skill level from these loaded sessions only. Cover architecture calls, debugging, infra/CI, frontend, backend, and workflow/tooling: where does their work operate at senior/staff level, where is it noticeably weaker, and what recurring blind spots or habits cost them the most time? Cite exact [S:C] IDs for every point. No praise without evidence; zero sugarcoating.",
  },
  {
    id: "judge",
    label: "Judge Competence",
    shortDesc: "One-shot technical skill & communication audit of a call, interview, or debugging session",
    category: "Agent Workflow",
    prompt:
      "Give an honest, evidence-based evaluation of the primary engineer or speaker's technical competence and explanation quality from these transcripts: (1) What they clearly know deeply and execute accurately, (2) Where they explained poorly, skipped critical steps, or reasoned fuzzily, (3) Anything technically wrong, fragile, or contradicted by logs/code. Quote key phrases or timestamps and cite exact [S:C] IDs. No praise without evidence.",
  },
];

export function getLensById(id: string): MentatLens | undefined {
  const norm = id.trim().toLowerCase();
  return FLAGSHIP_LENSES.find((l) => l.id === norm);
}

export function buildReviewPrompt(diffText: string, customNote?: string): string {
  const lens = getLensById("review")!;
  const note = customNote?.trim() ? `\nAdditional reviewer focus: ${customNote.trim()}\n` : "";
  const clipped = diffText.length > 18_000 ? `${diffText.slice(0, 18_000)}\n... [diff truncated at 18,000 chars]` : diffText;
  return `${lens.prompt}${note}\n\n=== PROPOSED GIT DIFF ===\n\`\`\`diff\n${clipped.trim()}\n\`\`\``;
}

import type { JiraConfig } from "../config";
import { JiraError, type JiraClient, type JiraIssueType, type JiraLinkType } from "../jira/client";

export interface PreflightResult {
  ok: boolean;
  account?: string;
  projectName?: string;
  projectStyle?: string;
  issueType?: JiraIssueType;
  linkType?: JiraLinkType;
  problems: string[];
}

/** Check credentials, project, issue type and link type before any write. */
export async function runPreflight(client: JiraClient, cfg: JiraConfig): Promise<PreflightResult> {
  const result: PreflightResult = { ok: false, problems: [] };

  try {
    const me = await client.myself();
    result.account = me.displayName ?? me.accountId;
  } catch (err) {
    const status = err instanceof JiraError ? err.status : undefined;
    result.problems.push(
      status === 401 || status === 403
        ? "Authentication failed: check JIRA_EMAIL and JIRA_API_TOKEN."
        : `Cannot reach Jira at ${cfg.baseUrl}: ${(err as Error).message}`,
    );
    return result;
  }

  try {
    const project = await client.getProject(cfg.projectKey);
    result.projectName = project.name;
    result.projectStyle = project.style;
    const types = project.issueTypes ?? [];
    result.issueType = types.find((t) => !t.subtask && t.name.toLowerCase() === cfg.issueType.toLowerCase());
    if (!result.issueType) {
      result.problems.push(
        `Issue type "${cfg.issueType}" not found in project ${cfg.projectKey}. ` +
          `Available: ${types.filter((t) => !t.subtask).map((t) => t.name).join(", ") || "(none)"}. Set JIRA_ISSUE_TYPE.`,
      );
    }
  } catch (err) {
    const status = err instanceof JiraError ? err.status : undefined;
    result.problems.push(
      status === 404
        ? `Project ${cfg.projectKey} not found or not visible to this account. Set JIRA_PROJECT_KEY.`
        : `Cannot read project ${cfg.projectKey}: ${(err as Error).message}`,
    );
  }

  try {
    const linkTypes = await client.getIssueLinkTypes();
    result.linkType = linkTypes.find((t) => t.name.toLowerCase() === cfg.linkType.toLowerCase());
    if (!result.linkType) {
      result.problems.push(
        `Issue link type "${cfg.linkType}" not found. Available: ${linkTypes.map((t) => t.name).join(", ")}. Set JIRA_LINK_TYPE.`,
      );
    }
  } catch (err) {
    result.problems.push(
      `Cannot read issue link types (is issue linking enabled for the site?): ${(err as Error).message}`,
    );
  }

  result.ok = result.problems.length === 0;
  return result;
}

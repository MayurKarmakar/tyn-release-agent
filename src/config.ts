import "dotenv/config";
import { z } from "zod";

// Parsed lazily, so `import --dry-run` runs without a .env file.

const nonEmpty = (name: string) =>
  z.string({ error: `${name} is not set` }).trim().min(1, `${name} is not set`);

const JiraEnv = z.object({
  JIRA_BASE_URL: nonEmpty("JIRA_BASE_URL")
    .url("JIRA_BASE_URL must be a URL such as https://your-site.atlassian.net")
    .transform((u) => u.replace(/\/+$/, "")),
  JIRA_EMAIL: nonEmpty("JIRA_EMAIL"),
  JIRA_API_TOKEN: nonEmpty("JIRA_API_TOKEN"),
  JIRA_PROJECT_KEY: nonEmpty("JIRA_PROJECT_KEY"),
  JIRA_ISSUE_TYPE: z.string().trim().min(1).default("Task"),
  JIRA_LINK_TYPE: z.string().trim().min(1).default("Relates"),
});

export interface JiraConfig {
  baseUrl: string;
  email: string;
  apiToken: string;
  projectKey: string;
  issueType: string;
  linkType: string;
}

export class ConfigError extends Error {
  override name = "ConfigError";
}

function parseOrThrow<T extends z.ZodType>(schema: T, section: string): z.infer<T> {
  const result = schema.safeParse(process.env);
  if (!result.success) {
    const problems = result.error.issues.map((i) => `  - ${i.message}`).join("\n");
    throw new ConfigError(
      `${section} configuration is incomplete:\n${problems}\nCopy .env.example to .env and fill it in.`,
    );
  }
  return result.data;
}

export function loadJiraConfig(overrides: { projectKey?: string } = {}): JiraConfig {
  const env = parseOrThrow(JiraEnv, "Jira");
  return {
    baseUrl: env.JIRA_BASE_URL,
    email: env.JIRA_EMAIL,
    apiToken: env.JIRA_API_TOKEN,
    projectKey: overrides.projectKey ?? env.JIRA_PROJECT_KEY,
    issueType: env.JIRA_ISSUE_TYPE,
    linkType: env.JIRA_LINK_TYPE,
  };
}

const LlmEnv = z.object({
  LLM_API_KEY: nonEmpty("LLM_API_KEY"),
  LLM_MODEL: z.string().trim().min(1).default("deepseek-flash"),
});

export interface LlmConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
}

export function loadLlmConfig(): LlmConfig {
  const env = parseOrThrow(LlmEnv, "LLM");
  const baseUrl = process.env.LLM_BASE_URL?.trim() || "https://api.deepseek.com/anthropic";
  return { baseUrl, apiKey: env.LLM_API_KEY, model: env.LLM_MODEL };
}

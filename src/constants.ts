export const CLIENT_ID = '9d1c250a-e61b-44d9-88ed-5944d1962f5e'

export const AUTHORIZE_URLS = {
  console: 'https://platform.claude.com/oauth/authorize',
  max: 'https://claude.ai/oauth/authorize',
} as const

export const CODE_CALLBACK_URL =
  'https://platform.claude.com/oauth/code/callback'

export const TOKEN_URL = 'https://platform.claude.com/v1/oauth/token'

/**
 * OAuth profile endpoint. With a valid account access token (Bearer) it returns
 * the signed-in account, including `account.email_address`. Used to label
 * stored accounts by their email so they're distinguishable in the account
 * store and failover debug logs.
 */
export const PROFILE_URL = 'https://api.anthropic.com/api/oauth/profile'

export const OAUTH_SCOPES = [
  'org:create_api_key',
  'user:profile',
  'user:inference',
  'user:sessions:claude_code',
  'user:mcp_servers',
  'user:file_upload',
]

export const TOOL_PREFIX = 'mcp_'

/**
 * Request headers OpenCode V2 adds for its own gateway/session affinity. They
 * carry no meaning for api.anthropic.com and only identify the client, so the
 * V2 request path drops them (V1 never sent them).
 */
export const OPENCODE_CLIENT_HEADER_PREFIXES = ['x-opencode-']
export const OPENCODE_CLIENT_HEADERS = [
  'x-session-affinity',
  'x-session-id',
  'x-parent-session-id',
]

export const REQUIRED_BETAS = [
  'oauth-2025-04-20',
  'interleaved-thinking-2025-05-14',
]

export const OPENCODE_IDENTITY_PREFIX = 'You are OpenCode'
/**
 * Opening sentences of OpenCode's own identity paragraph. V1 starts its prompt
 * with "You are OpenCode…"; V2 starts with "You are an AI agent running in
 * OpenCode, a coding agent harness…". Paragraphs containing any of these are
 * dropped and replaced by the Claude Code identity.
 */
export const OPENCODE_IDENTITY_PREFIXES = [
  OPENCODE_IDENTITY_PREFIX,
  'You are an AI agent running in OpenCode',
]
export const CLAUDE_CODE_IDENTITY =
  "You are a Claude agent, built on Anthropic's Claude Agent SDK."

export const CCH_SALT = '59cf53e54c78'
export const CCH_POSITIONS = [4, 7, 20]
/**
 * Spoofed Claude Code client version. Anthropic gates newer models on a
 * minimum client version (e.g. claude-opus-5 requires >= 2.1.280) and rejects
 * older clients with "Claude Code <version> does not support this model".
 * Keep this at or above the newest gate; bump when a new model is refused.
 */
export const CLAUDE_CODE_VERSION = '2.1.280'
export const CLAUDE_CODE_ENTRYPOINT = 'sdk-cli'

/** Derived from CLAUDE_CODE_VERSION so the two can never drift apart. */
export const USER_AGENT = `claude-cli/${CLAUDE_CODE_VERSION} (external, cli)`

/**
 * Anchors that identify paragraphs to remove from the system prompt.
 * Any paragraph (text between blank lines) containing one of these
 * strings is removed entirely.
 *
 * This is resilient to upstream rewording — as long as the anchor
 * string (typically a URL) still appears somewhere in the paragraph,
 * the removal works regardless of how the surrounding text changes.
 */
export const PARAGRAPH_REMOVAL_ANCHORS = [
  // Help/feedback block — references the OpenCode GitHub repo
  'github.com/anomalyco/opencode',
  // OpenCode docs guidance — references the OpenCode docs URL
  'opencode.ai/docs',
]

/**
 * Inline text replacements applied after paragraph removal.
 * These handle cases where "OpenCode" appears inside a paragraph
 * we want to keep (so we can't remove the whole paragraph).
 */
export const TEXT_REPLACEMENTS: { match: string; replacement: string }[] = [
  { match: 'if OpenCode honestly', replacement: 'if the assistant honestly' },
]

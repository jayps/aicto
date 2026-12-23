import { home, now, Stopped, NeedsJP } from './util.js';
import { refuse, redact } from './guard.js';
import { SITES } from './box.js';

/** The Claude plan has run out for now. */
export class PlanLimit extends Error { constructor(until) { super('Your Claude plan has reached its limit.'); this.name = 'PlanLimit'; this.until = until || Date.now() + 30 * 60000; } }

/* Agents run on JP's Claude plan. Anything that would switch them to paid API billing, and every other
   sign-in on this Mac, is left out of their environment. */
const DROP = /^(ANTHROPIC_|CLAUDE_CODE_USE_|AWS_|AZURE_|ARM_|GH_|GITHUB_|GOOGLE_|NPM_TOKEN|DOCKER_|SSH_|OPENAI_)|(_TOKEN|_SECRET|_PASSWORD|_KEY)$/;
export const cleanEnv = (extra = {}) => ({ ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !DROP.test(k))), ...extra });
/** Only Claude itself gets JP's Claude sign-in. */
const claudeEnv = extra => cleanEnv({ ...(process.env.CLAUDE_CODE_OAUTH_TOKEN ? { CLAUDE_CODE_OAUTH_TOKEN: process.env.CLAUDE_CODE_OAUTH_TOKEN } : {}), CLAUDE_AGENT_SDK_CLIENT_APP: 'aicto', ...extra });

export class Claude {
  constructor(sdk, box) { this.sdk = sdk; this.box = box; }

  /**
   * Run Claude once and wait for it.
   *  read:   folders it may look in            write: the one folder it may change (turns the sandbox on)
   *  schema: ask for an answer in this shape   tools: built-in tools to offer    allow: tool names or patterns it may use
   *  onSession: told the session id as soon as it exists, so the work can be picked up after a crash
   *  skills: a folder made by the app that holds the project's skills
   *  nudge:  returns text to hand over after the next step (JP's messages to a running agent)
   */
  async run({ prompt, system, cwd = home, read = [], write = null, tools = [], allow, servers, schema, session, model, connectors = false, web = false, hide = [], onText, nudge, onSession, signal, maxTurns, skills = null }) {
    const ctrl = new AbortController(), stop = () => ctrl.abort();
    if (signal?.aborted) throw new Stopped(); signal?.addEventListener('abort', stop, { once: true });
    const gate = allow || [...tools, 'StructuredOutput', ...Object.keys(servers || {}).map(s => new RegExp(`^mcp__${s}__`)), ...(skills ? ['Skill'] : [])];
    const options = {
      cwd, abortController: ctrl, resume: session, model, maxTurns,
      env: claudeEnv({ ...(connectors ? { MCP_CONNECTION_NONBLOCKING: '0', MCP_CONNECT_TIMEOUT_MS: '30000' } : {}), ...(write ? { ...this.box.env, GIT_AUTHOR_NAME: 'AI CTO', GIT_AUTHOR_EMAIL: 'aicto@localhost', GIT_COMMITTER_NAME: 'AI CTO', GIT_COMMITTER_EMAIL: 'aicto@localhost' } : {}) }),
      systemPrompt: { type: 'preset', preset: 'claude_code', append: system || '' },
      // No settings files: their hooks would run outside the sandbox, on files an agent wrote. Skills come from the app's own copy.
      settingSources: [], ...(skills ? { skills: 'all', plugins: [{ type: 'local', path: skills, skipMcpDiscovery: true }], settings: { disableSkillShellExecution: true } } : {}),
      tools: [...tools, ...(skills ? ['Skill'] : [])], permissionMode: write ? 'acceptEdits' : 'default', permissionPrompts: 'none',
      allowedTools: [...tools.filter(t => !['Bash', 'Edit', 'Write', 'WebFetch'].includes(t)).flatMap(t => t === 'Read' ? ['Read', ...read.map(d => `Read(/${d}/**)`)] : [t]), ...(web ? ['WebFetch(domain:learn.microsoft.com)'] : []), ...(skills ? ['Skill'] : []), ...Object.keys(servers || {}).map(s => `mcp__${s}__*`)],
      mcpServers: servers || {}, strictMcpConfig: !connectors,
      ...(schema ? { outputFormat: { type: 'json_schema', schema } } : {}),
      ...(write ? { sandbox: { enabled: true, failIfUnavailable: true, autoAllowBashIfSandboxed: true, allowUnsandboxedCommands: false,
        network: { allowedDomains: SITES, strictAllowlist: true, allowLocalBinding: true },
        filesystem: this.box.files(write, skills ? [skills] : []) } } : {}),
      hooks: {
        PreToolUse: [{ onFailure: 'block', hooks: [async i => {
          if (i.hook_event_name !== 'PreToolUse') return {};
          const why = refuse(i.tool_name, i.tool_input, { cwd, read: skills ? [...read, skills] : read, write, tools: gate });
          if (why) return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: why } };
          // Connector tools aren't on any allow list of the session, so the one place that knows they only read says yes.
          return connectors && i.tool_name.startsWith('mcp__') ? { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow' } } : {};
        }] }],
        PostToolUse: [{ hooks: [async i => {
          if (i.hook_event_name !== 'PostToolUse') return {};
          const out = redact(i.tool_response, hide), say = nudge?.();
          const o = { hookEventName: 'PostToolUse' };
          if (JSON.stringify(out) !== JSON.stringify(i.tool_response)) o.updatedToolOutput = out;
          if (say) o.additionalContext = say;
          return Object.keys(o).length > 1 ? { hookSpecificOutput: o } : {};
        }] }],
      },
    };
    for (const k of Object.keys(options)) if (options[k] === undefined) delete options[k];
    let res = null, id = session || null, limit = null, servers_ = [];
    const q = this.sdk.query({ prompt, options });
    try {
      for await (const m of q) {
        if (m.session_id && m.session_id !== id) { id = m.session_id; }
        if (m.type === 'system' && m.subtype === 'init') onSession?.(id);
        if (m.type === 'system' && m.subtype === 'init') {
          servers_ = m.mcp_servers || [];
          if (m.apiKeySource && !['none', 'oauth'].includes(m.apiKeySource)) { ctrl.abort(); throw new NeedsJP('Claude Code on this Mac is set to an API key, which costs money for every task. Sign in with your Claude plan instead.'); }
        } else if (m.type === 'rate_limit_event') {
          const r = m.rate_limit_info;
          // With extra usage switched on, going past the plan would cost money. Stop at the warning instead.
          if (r.status === 'rejected' || r.rateLimitType === 'overage' || (r.status === 'allowed_warning' && r.overageEnabled && (r.utilization ?? 1) >= 0.95)) { limit = new PlanLimit(r.resetsAt && r.resetsAt * (r.resetsAt < 1e12 ? 1000 : 1)); ctrl.abort(); break; }
        } else if (m.type === 'assistant' && !m.parent_tool_use_id) {
          const t = m.message.content.filter(c => c.type === 'text').map(c => c.text).join('').trim(); if (t) onText?.(t);
        } else if (m.type === 'result') res = m;
      }
    } catch (e) {
      if (limit) throw limit; if (signal?.aborted) throw new Stopped(); if (e instanceof NeedsJP) throw e;
      if (/not logged in|\/login|authentication|401/i.test(e.message)) throw new NeedsJP('Claude Code on this Mac isn\'t signed in to your Claude plan.');
      if (!res) throw Object.assign(e, { session: id });
    } finally { signal?.removeEventListener('abort', stop); }
    if (limit) throw limit; if (signal?.aborted) throw new Stopped();
    if (!res || res.is_error || res.subtype !== 'success') {
      const t = res?.result || (res?.errors || []).join('. ') || 'The agent stopped without an answer.';
      if (/limit reached|usage limit|hit your .*limit/i.test(t)) throw new PlanLimit();
      if (/not logged in|\/login/i.test(t)) throw new NeedsJP('Claude Code on this Mac isn\'t signed in to your Claude plan.');
      throw Object.assign(new Error(t), { session: id });
    }
    return { text: res.result, data: res.structured_output, session: id, servers: servers_, at: now() };
  }
}

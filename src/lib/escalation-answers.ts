/**
 * lib/escalation-answers.ts — the repository owner's reply on a needs-question escalation
 * reaches the fix rung (W1-T4471; MASTER-PLAN §4/§7, W1-T435, W1-T2496, W1-T2696).
 *
 * THE GAP THIS CLOSES. The fix rung's operator steering (`operatorVerdictEvidence`, lib/sweep.ts)
 * reads exactly two sources: an `operator_feedback` ledger row, and an `answer` line in
 * `plan/questions.ndjson`. The ONLY writer of the latter used to be the console's
 * `POST /v1/questions/answer`. A reply typed on the GitHub issue itself — where the operator was
 * asked, and where a phone push notification takes them — reached nothing: it sat on the issue,
 * unread, forever. This module is the read side that closes that: it polls OPEN needs-question
 * issues the fleet itself opened, and lands an accepted reply in the SAME store
 * `appendQuestionAnswer` (lib/worker.ts) already writes — one sink, whichever channel answered.
 */

/**
 * OPERATOR-ONLY, BY DESIGN (G-6). remudero's own public repo is deliberately excluded from the
 * issues-intake lane (lib/managed-repos.ts) — the public's issue text stays off this fleet's
 * prompts. A needs-question issue is opened on the SAME public repo, so this reader accepts only
 * an authorized human: a configured login, the repository owner when no list is set, or a repository admin. Every other
 * comment is counted and ledgered as `escalation_answer.ignored` — its TEXT never reaches
 * {@link answerTextFor}, {@link appendQuestionAnswer}, or a prompt. Dropping this check is exactly
 * this task's own falsifier: a public commenter's text would then reach the question store.
 *
 * AN ANSWER IS AN INPUT, NEVER A COMMAND (W1-T2496's invariant, held here too). A reply whose
 * leading words name one of the issue's own option labels selects that option — the accepted
 * answer text is that option's LABEL, never a route or a kind, so nothing here can execute
 * anything. Any other reply is recorded verbatim as the constraint the next fix round
 * re-dispatches with. Acknowledgement is a `+1` reaction on the accepted comment (design iv) —
 * this module never posts a comment on the public issue. IDEMPOTENT PER COMMENT (design ii):
 * `plan/questions.ndjson`'s own `origin` field (`issue#<n>:comment:<id>`) is the dedup key.
 *
 * A REACTION ANSWERS TOO (W1-T4471 -> W1-T4676). Typing a comment is not the only channel a phone
 * push notification leaves open — a thumbs-up/thumbs-down on the issue ITSELF is one tap. `+1`
 * accepts the issue's own `## Recommendation` (an option label, same as a typed reply naming it);
 * `-1` declines it; both land in the SAME `plan/questions.ndjson` store as a typed reply would.
 * OPERATOR-ONLY here too, but GitHub's reactions endpoint carries NO `author_association` field the
 * way comments do (there is no per-reaction relationship classification to read) — so this reader
 * compares a reaction's `user.login` against the repo owner login the gateway itself was built
 * with, then checks repository admin permission, when no explicit human list is configured.
 * Accepting a reaction posts `eyes` on the same issue so the acknowledgement cannot be
 * read back as an answer, even when the fleet uses a repository admin’s credentials.
 */

import { existsSync, readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { systemClock, type Clock } from "./clock.js";
import { ghExec, ghTextAsync } from "./github-transport.js";
import { appendLedger, appendLedgerWhole, type LedgerWriterDeps } from "./ledger.js";
import { readLiveLedgerRows } from "./live-ledger-tail.js";
import { appendQuestionAnswer, type QuestionAnswerEntry } from "./worker.js";
import { hostWorktreeGitAsync } from "./worktree-git.js";
import { contributionOriginFromRest, feedbackContentDigest, observeFeedbackSource, readAdmissionRestAsync,
  type AdmissionRead, type AdmissionSettings, type FeedbackAdmissionSubject } from "./contributor-admission.js";
import { createEscalationTriageHistoryReader, type EscalationTriageHistoryReader, type EscalationTriageSlice } from "./sweep.js";
import { captureFeedbackReply, replyRefusalFor, type PanelGraphDeps } from "./panel-graph.js";
import { feedbackEntryRepoPath, findFeedbackBySubmissionKey, listFeedback, qualifyCanonicalGrillContinuation, stageFeedbackCapture, type FeedbackEntry } from "./feedback.js";
import { parse as parseYaml } from "yaml";
import { readQueuedFeedbackRecords } from "./feedback-landing.js";
import {
  ASK_TYPE_LABEL,
  escalationBodyInLegacyOrder,
  escalationTaskId,
  escalationIssueTitle,
  ghIssueGatewayAsync,
  issueGatewayRepository,
  labelledIssuesRestArgs,
  parseLabelledIssuesRest,
  pooledIssueIsCodeRepositorys,
  issueUrlRepository,
  recordsAnotherCodeRepository,
  renderIssueBody,
  scopedToCodeRepository,
  splitConcatenatedJsonPages,
  tryEscalateAsync,
  type AsyncIssueGateway,
  type EscalateDeps,
  type Escalation,
  type OpenIssue,
} from "./escalate.js";

/** The label {@link renderIssueBody} tags a needs-question issue with at creation time — see
 *  escalate.ts's own `ASK_TYPE_LABEL`. Read through the exported constant, never a second
 *  hardcoded string, so a relabel there can never silently orphan this reader. */
const NEEDS_QUESTION_LABEL = ASK_TYPE_LABEL.question;

/** One comment on an OPEN needs-question issue, normalized to the shape this reader needs. */
export interface EscalationIssueComment {
  id: number;
  body: string;
  authorLogin: string;
  /** GitHub's own vocabulary: `OWNER`, `MEMBER`, `COLLABORATOR`, `CONTRIBUTOR`, `NONE`, … . Only
   *  `OWNER` is the legacy fallback; an explicit login list replaces it. */
  authorAssociation: string;
  /** `"User"` or `"Bot"` (GitHub's `user.type`) — a bot commenting as the repo owner (a fleet
   *  automation posting under the same account) is still refused. */
  authorType: string;
  sourceSubject?: FeedbackAdmissionSubject;
}

/** One reaction on an OPEN needs-question issue ITSELF (never a comment) — W1-T4676. */
export interface EscalationIssueReaction {
  id: number;
  /** GitHub's own reaction vocabulary (`+1`, `-1`, `laugh`, `hooray`, `confused`, `heart`,
   *  `rocket`, `eyes`) — only `+1`/`-1` are ever acted on; every other content is skipped. */
  content: string;
  authorLogin: string;
  /** `"User"` or `"Bot"` (GitHub's `user.type`). */
  authorType: string;
  createdAt?: string;
  sourceSubject?: FeedbackAdmissionSubject;
}

/** What {@link readEscalationAnswers} needs from GitHub — a NARROWER surface than {@link
 *  "./escalate.js".IssueGateway}: it only ever reads (`listOpen`, `listComments`,
 *  `listReactions`) and acknowledges (`reactPlusOne`, `acknowledgeIssueReaction`), never creates,
 *  closes, or comments. Reactions require `listReactions` and a source of operator authority. */
export interface EscalationAnswerGateway {
  readonly admission?: AdmissionSettings;
  readonly sourceRead?: AdmissionRead;
  /** OPEN issues carrying `label` — the same REST read {@link "./escalate.js".IssueGateway.listOpen}
   *  makes. THROWS on a `gh` read failure; the caller degrades to "nothing new this pass". */
  listOpen(label: string): ListedIssue[] | Promise<ListedIssue[]>;
  /** Change token from the latest list; absent or incomplete metadata always reads. */
  changeKey?(issueNumber: number, issueUrl?: string): string | undefined;
  /** Every comment on one issue, oldest first (GitHub's own order). THROWS on a `gh` read
   *  failure; the caller skips just that issue this pass. */
  listComments(issueNumber: number, issueUrl?: string): EscalationIssueComment[] | Promise<EscalationIssueComment[]>;
  /** W1-T13710: the repository's comments created or edited at or after `since`. THROWS on a failed or odd read; the
   *  caller then reads every issue. With no since, gives only the newest comment's updated_at. Optional. */
  listCommentsSince?(since: string | undefined): Promise<CommentsSinceRead>;
  /** Every reaction on the issue ITSELF, oldest first. THROWS on a `gh` read failure; the caller
   *  skips just that issue's reactions this pass. Optional — see the interface's own header. */
  listReactions?(issueNumber: number, issueUrl?: string): EscalationIssueReaction[] | Promise<EscalationIssueReaction[]>;
  /** The repository owner's GitHub login, used for reactions when no operator list is set. */
  readonly ownerLogin?: string;
  /** In a routed pool, use the owner of the repository that holds this issue. */
  ownerLoginForIssue?(issueUrl: string): string | undefined;
  /** Explicit human principals from validated config; when present replaces owner inference on both channels. */
  readonly operatorLogins?: readonly string[];
  /** Whether `login` holds admin permission on the issue's repository. Throws on an unreadable
   *  permission, which skips the comment or, for a reaction, defers all answers on that issue. */
  isRepoAdmin?(login: string, issueUrl?: string): Promise<boolean>;
  /** Refusal alarms use the escalation writer, separate from answer acknowledgements. */
  readonly refusalIssues?: AsyncIssueGateway;
  /** Acknowledge an ACCEPTED reply with a `+1` reaction — never a posted comment (design iv).
   *  Best-effort: a failed reaction never blocks the answer from landing. */
  reactPlusOne(commentId: number, issueUrl?: string): void;
  /** Acknowledge an accepted issue-level vote with `eyes` on the issue itself. Best-effort. */
  acknowledgeIssueReaction?(issueNumber: number, issueUrl?: string): void;
}

/** W1-T13688: an open issue with the comment and reaction counts its list row gave, as given (absent when not). */
export interface ListedIssue extends OpenIssue {
  listedComments?: unknown;
  listedReactions?: unknown;
}

/** W1-T13710: what one since read gave. `issueNumbers` is absent for a read with no since. */
export interface CommentsSinceRead {
  issueNumbers?: number[];
  newestUpdatedAt?: string;
}

/** W1-T13688: true only for a listed count of exactly 0; a missing or odd count reads as before. */
function listedNone(count: unknown): boolean {
  return Number.isSafeInteger(count) && count === 0;
}

/** One raw comment row as GitHub's REST `/issues/{n}/comments` endpoint returns it. */
interface RestCommentRow {
  id: number;
  body?: string;
  author_association?: string;
  updated_at?: string;
  user?: { id?: number; login?: string; type?: string } | null;
}

/** One raw reaction row as GitHub's REST `/issues/{n}/reactions` endpoint returns it — NO
 *  `author_association` field (unlike {@link RestCommentRow}); see this module's header. */
interface RestReactionRow {
  id: number;
  content?: string;
  created_at?: string;
  user?: { id?: number; login?: string; type?: string } | null;
}

/** The real gateway: `gh api`, matching escalate.ts's `ghIssueGateway` REST discipline (never
 *  `gh issue`/`gh pr` subcommands, which route through GraphQL `search()` and are throttled
 *  account-wide here). `reactPlusOne` posts with a bare `-f` body and NO `-X`/`--method` flag —
 *  gh infers POST from the presence of `-f` — so it is intentionally NOT one of the write-verb
 *  argv shapes `test/authority-ratchet.test.ts` scans for (this is an acknowledgement reaction,
 *  never a repo-content write in that census's sense: it changes nothing an operator or the fix
 *  rung reads back).
 */
export function ghEscalationAnswerGateway(
  owner: string,
  repo: string,
  // W1-T6248: reads go through the async transport, which awaits the same cadence gap and lock
  // the synchronous one slept through on the daemon loop (a 20.3 s block, live profile 2026-10-07).
  readText: (args: string[]) => Promise<string> = (args) => ghTextAsync(args),
  operatorLogins?: readonly string[],
  feedback?: { settings: AdmissionSettings; read?: AdmissionRead },
  // W1-T14998: the code repository whose replies this reader lands; `owner/repo` is where its escalation issues live.
  codeRepository = `${owner}/${repo}`,
  // W1-T14998: a routed pool can also have legacy issues in the code repository. Keep each issue's
  // comment/reaction reads and acknowledgements on the repository named by its URL.
  additionalRepositories: readonly string[] = [],
): EscalationAnswerGateway {
  const repositories = [...new Set([`${owner}/${repo}`, ...additionalRepositories].map(value => value.toLowerCase()))];
  if (repositories.length > 1) {
    const readers = repositories.map(repository => {
      const [readOwner, readRepo] = repository.split("/") as [string, string];
      return ghEscalationAnswerGateway(readOwner, readRepo, readText, operatorLogins, feedback, codeRepository);
    });
    const byUrl = (url?: string): EscalationAnswerGateway => {
      const named = url === undefined ? undefined : issueUrlRepository(url)?.toLowerCase();
      const index = named === undefined ? -1 : repositories.indexOf(named);
      if (index < 0) throw new Error(`issue URL does not name a configured escalation repository: ${url ?? "missing"}`);
      return readers[index]!;
    };
    const primary = readers[0]!;
    const cursors = new Map<string, string>();
    return {
      ...primary,
      async listOpen(label) {
        const lists = await Promise.all(readers.map(reader => reader.listOpen(label)));
        return lists.flat();
      },
      changeKey(issueNumber, issueUrl) { return byUrl(issueUrl).changeKey?.(issueNumber, issueUrl); },
      listComments(issueNumber, issueUrl) { return byUrl(issueUrl).listComments(issueNumber, issueUrl); },
      async listCommentsSince(since) {
        const reads: CommentsSinceRead[] = await Promise.all(readers.map((reader, index) => {
          const repository = repositories[index]!;
          return reader.listCommentsSince?.(cursors.get(repository) ?? since) ?? {};
        }));
        const issueNumbers = new Set<number>();
        const newest: string[] = [];
        reads.forEach((read, index) => {
          const repository = repositories[index]!;
          if (read.newestUpdatedAt !== undefined) {
            cursors.set(repository, read.newestUpdatedAt);
            newest.push(read.newestUpdatedAt);
          }
          for (const number of read.issueNumbers ?? []) issueNumbers.add(number);
        });
        const newestUpdatedAt = newest.sort((a, b) => Date.parse(b) - Date.parse(a))[0];
        return since === undefined ? { newestUpdatedAt }
          : { issueNumbers: [...issueNumbers], newestUpdatedAt };
      },
      ownerLoginForIssue(issueUrl) { return byUrl(issueUrl).ownerLogin; },
      listReactions(issueNumber, issueUrl) { return byUrl(issueUrl).listReactions?.(issueNumber, issueUrl) ?? []; },
      isRepoAdmin(login, issueUrl) { return byUrl(issueUrl).isRepoAdmin?.(login, issueUrl) ?? Promise.resolve(false); },
      reactPlusOne(commentId, issueUrl) { byUrl(issueUrl).reactPlusOne(commentId, issueUrl); },
      acknowledgeIssueReaction(issueNumber, issueUrl) { byUrl(issueUrl).acknowledgeIssueReaction?.(issueNumber, issueUrl); },
    };
  }
  const repoArg = `${owner}/${repo}`;
  // The alarm gateway, unscoped: it names the host's route for `repoArg`, so it says whether these issues are a pool.
  const refusalRaw = ghIssueGatewayAsync(owner, repo, { exec: readText, scopeToCodeRepository: false });
  // W1-T14998: a pool when the issues live in another repository than the code one, or when a configured escalation
  // repository is this one (the ops catalog's daemon reads the pool core and site file in). Only a pool is filtered,
  // with the reconciler's rule; an unrouted reader answers its own issues as on main, never one recording another.
  const routed = codeRepository.toLowerCase() !== repoArg.toLowerCase() || issueGatewayRepository(refusalRaw) !== undefined;
  const own = (issue: ListedIssue): boolean => routed ? pooledIssueIsCodeRepositorys(issue, codeRepository, repoArg)
    : !recordsAnotherCodeRepository(issue.body, codeRepository);
  const run = (args: string[]) => ghExec(args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  const parents = new Map<number, FeedbackAdmissionSubject>();
  const changeKeys = new Map<number, string>();
  const adminReads = new Map<string, Promise<boolean>>();
  let repository: FeedbackAdmissionSubject["repository"];
  const subject = (kind: FeedbackAdmissionSubject["kind"], sourceRef: string, issueNumber: number,
    item: RestCommentRow | RestReactionRow, parent?: FeedbackAdmissionSubject): FeedbackAdmissionSubject => ({
    kind, sourceRef, repository, issueNumber, itemId: item.id, observedAtMs: systemClock.now(),
    origin: contributionOriginFromRest(item),
    revision: "content" in item
      ? { createdAt: (item as RestReactionRow).created_at, contentDigest: feedbackContentDigest(item.content) }
      : { updatedAt: (item as RestCommentRow).updated_at, contentDigest: feedbackContentDigest((item as RestCommentRow).body) },
    ...(parent?.itemId && parent.revision ? { parent: { kind: "issue" as const, itemId: parent.itemId, revision: parent.revision } } : {}),
  });
  return {
    admission: feedback?.settings,
    sourceRead: feedback?.read,
    ownerLogin: owner,
    operatorLogins,
    isRepoAdmin(login) {
      const key = login.toLowerCase();
      let read = adminReads.get(key);
      if (read === undefined) {
        read = readText(["api", `repos/${repoArg}/collaborators/${encodeURIComponent(login)}/permission`])
          .then((raw) => {
            const permission = (JSON.parse(raw) as { permission?: unknown } | null)?.permission;
            if (permission === "admin") return true;
            if (permission === "maintain" || permission === "write" || permission === "triage" ||
                permission === "read" || permission === "none") return false;
            throw new Error("unreadable repository permission");
          });
        read.catch(() => {
          // deliberate: a failed read is not cached, so the next pass reads it again rather than
          // inheriting a refusal; the caller sees the same rejection through `read` and counts it.
          if (adminReads.get(key) === read) adminReads.delete(key);
        });
        adminReads.set(key, read);
      }
      return read;
    },
    // Routed, its alarm lists, dedupes onto and stamps only this code repository's pooled issues, the pool being this
    // repository itself included; unrouted, it is the repository's own gateway, unfiltered and unstamped.
    refusalIssues: scopedToCodeRepository(refusalRaw, repoArg, codeRepository, routed),
    changeKey(issueNumber) { return changeKeys.get(issueNumber); },
    async listOpen(label) {
      changeKeys.clear();
      adminReads.clear(); // Share permission reads within a walk and recheck authority on the next one.
      const raw = await readText(labelledIssuesRestArgs(repoArg, label, "open"));
      const listed = parseLabelledIssuesRest(raw);
      const rows = splitConcatenatedJsonPages(raw).flatMap(chunk => JSON.parse(chunk)) as Array<RestCommentRow & {
        number: number; title?: string; labels?: unknown; pull_request?: unknown; comments?: unknown;
        reactions?: { total_count?: unknown } | null;
      }>;
      const counts = new Map(rows.map(item => [item.number, item]));
      const issues: ListedIssue[] = listed.filter(own).map(issue => {
        const row = counts.get(issue.number);
        // Counts cover new comments and issue reactions; updated_at also invalidates issue edits.
        // Missing metadata is not an unchanged issue. Keep the listed token, never a post-read token.
        if (typeof row?.updated_at === "string" && Number.isFinite(Date.parse(row.updated_at))
          && Number.isSafeInteger(row.comments) && Number(row.comments) >= 0
          && Number.isSafeInteger(row.reactions?.total_count) && Number(row.reactions?.total_count) >= 0) {
          changeKeys.set(issue.number, JSON.stringify([row.updated_at, row.comments, row.reactions?.total_count]));
        }
        return { ...issue,
          ...(row?.comments === undefined ? {} : { listedComments: row.comments }),
          ...(row?.reactions?.total_count === undefined ? {} : { listedReactions: row.reactions.total_count }) };
      });
      if (feedback === undefined) return issues;
      repository = undefined;
      parents.clear();
      try {
        const response = await (feedback.read ?? readAdmissionRestAsync)(`repos/${repoArg}`);
        const row = response.body as { id?: number; full_name?: string; private?: boolean } | null;
        if (response.status === 200 && row?.full_name === repoArg && Number.isSafeInteger(row.id) && row.id! > 0
          && typeof row.private === "boolean") repository = { id: row.id, fullName: row.full_name, private: row.private };
      } catch { /* Unreadable identity stays missing; accepted legacy replies still land in shadow. */ }
      for (const item of rows) {
        if ("pull_request" in item) continue;
        parents.set(item.number, { ...subject("issue", `${repoArg}#${item.number}`, item.number, item),
          revision: { updatedAt: item.updated_at, contentDigest: feedbackContentDigest([item.title, item.body, item.labels]) } });
      }
      return issues;
    },
    async listComments(issueNumber) {
      const raw = await readText(["api", `repos/${repoArg}/issues/${issueNumber}/comments?per_page=100`, "--paginate"]);
      const rows = splitConcatenatedJsonPages(raw).flatMap((chunk) => {
        const page = JSON.parse(chunk) as unknown;
        if (!Array.isArray(page)) throw new Error(`listComments: expected a JSON array page, got ${typeof page}`);
        return page as RestCommentRow[];
      });
      return rows.map((r) => ({
        id: r.id,
        body: r.body ?? "",
        authorLogin: r.user?.login ?? "",
        authorAssociation: r.author_association ?? "NONE",
        authorType: r.user?.type ?? "User",
        ...(feedback === undefined ? {} : { sourceSubject: subject("issue-comment", `${repoArg}#${issueNumber}/comment/${r.id}`, issueNumber, r) }),
      }));
    },
    async listCommentsSince(since) {
      const raw = await readText(since === undefined
        ? ["api", `repos/${repoArg}/issues/comments?sort=updated&direction=desc&per_page=1`]
        : ["api", `repos/${repoArg}/issues/comments?since=${encodeURIComponent(since)}&per_page=100`, "--paginate"]);
      const rows = splitConcatenatedJsonPages(raw).flatMap((chunk) => {
        const page = JSON.parse(chunk) as unknown;
        if (!Array.isArray(page)) throw new Error(`listCommentsSince: expected a JSON array page, got ${typeof page}`);
        return page as Array<{ issue_url?: unknown; updated_at?: unknown }>;
      });
      let newestUpdatedAt: string | undefined;
      const issueNumbers = new Set<number>();
      for (const row of rows) {
        if (typeof row.updated_at !== "string" || Number.isNaN(Date.parse(row.updated_at))) {
          throw new Error("listCommentsSince: a comment row has no updated_at");
        }
        if (newestUpdatedAt === undefined || Date.parse(row.updated_at) > Date.parse(newestUpdatedAt)) newestUpdatedAt = row.updated_at;
        if (since === undefined) continue;
        const issueNumber = Number(/\/issues\/(\d+)$/.exec(typeof row.issue_url === "string" ? row.issue_url : "")?.[1]);
        if (!Number.isSafeInteger(issueNumber) || issueNumber <= 0) throw new Error("listCommentsSince: a comment row names no issue");
        issueNumbers.add(issueNumber);
      }
      return since === undefined ? { newestUpdatedAt } : { issueNumbers: [...issueNumbers], newestUpdatedAt };
    },
    async listReactions(issueNumber) {
      const raw = await readText(["api", `repos/${repoArg}/issues/${issueNumber}/reactions?per_page=100`, "--paginate"]);
      const rows = splitConcatenatedJsonPages(raw).flatMap((chunk) => {
        const page = JSON.parse(chunk) as unknown;
        if (!Array.isArray(page)) throw new Error(`listReactions: expected a JSON array page, got ${typeof page}`);
        return page as RestReactionRow[];
      });
      return rows.map((r) => ({
        id: r.id,
        content: r.content ?? "",
        authorLogin: r.user?.login ?? "",
        authorType: r.user?.type ?? "User",
        ...(r.created_at === undefined ? {} : { createdAt: r.created_at }),
        ...(feedback === undefined ? {} : { sourceSubject: subject("issue-reaction", `${repoArg}#${issueNumber}/reaction/${r.id}`, issueNumber, r, parents.get(issueNumber)) }),
      }));
    },
    reactPlusOne(commentId) {
      run(["api", `repos/${repoArg}/issues/comments/${commentId}/reactions`, "-f", "content=+1"]);
    },
    acknowledgeIssueReaction(issueNumber) {
      run(["api", `repos/${repoArg}/issues/${issueNumber}/reactions`, "-f", "content=eyes"]);
    },
  };
}

function operatorRefusal(
  author: Pick<EscalationIssueComment, "authorLogin" | "authorType">,
  operatorLogins: readonly string[] | undefined,
  legacyOwner: boolean,
): string | undefined {
  if (author.authorType.toLowerCase() === "bot" || /\[bot\]$/i.test(author.authorLogin)) return "bot";
  if (operatorLogins !== undefined) {
    return operatorLogins.some(login => login.toLowerCase() === author.authorLogin.toLowerCase())
      ? undefined : "not-configured-operator";
  }
  return legacyOwner ? undefined : "not-owner";
}

/** W1-T13223: text only the fleet writes on an escalation issue. Fleet automation can post as an operator's own
 *  login (at least 105 dedup observations and 13 revalidation refreshes by cao825 since 2026-11-01), so authorship
 *  alone cannot tell the fleet from the operator; these bodies are never an answer, whoever posted them. */
const FLEET_OBSERVATION_TEXT: readonly RegExp[] = [
  /^Another escalation observed the same condition \(/,
  /^Still open as of \S+ \(issue-revalidation garden, /,
];

/** The live fleet's observation comments start with a producer heading, including under an operator login. */
export function isFleetObservationText(body: string): boolean {
  const text = body.trimStart();
  return FLEET_OBSERVATION_TEXT.some((re) => re.test(text));
}

export function isFleetAuthoredText(body: string): boolean {
  return isFleetObservationText(body) || /_Opened automatically by Remudero \(MASTER-PLAN §4 escalation taxonomy\)/.test(body);
}

/** OWNER-ONLY for a reaction — a login match against `ownerLogin` (see this module's header for
 *  why a reaction, unlike a comment, cannot be checked via `author_association`), plus the same
 *  not-a-bot defense-in-depth the comment reader applies. Exported for a direct unit test. */
export function isOwnerReaction(r: EscalationIssueReaction, ownerLogin: string): boolean {
  return operatorRefusal(r, undefined, r.authorLogin.toLowerCase() === ownerLogin.toLowerCase()) === undefined;
}

/** The option labels an issue's own `## Options` section names, in the exact form {@link
 *  "./escalate.js".renderIssueBody} rendered them (`- **label** — detail`). */
function parseOptionLabels(issueBody: string): string[] {
  const section = /##\s*Options\s*\n([\s\S]*?)(?=\n##\s|$)/i.exec(escalationBodyInLegacyOrder(issueBody))?.[1] ?? "";
  return [...section.matchAll(/^-\s*\*\*(.+?)\*\*/gm)].map((m) => m[1].trim());
}

/** The `## Recommendation` line {@link "./escalate.js".renderIssueBody} rendered — one option's
 *  own label (`Escalation.recommendation` "must be one of options[].label", escalate.ts), never
 *  a multi-line block, so ONLY the line right after the heading is read (the heading's section
 *  runs to the body's end, unlike {@link parseOptionLabels}'s `## Options`, since Recommendation
 *  is renderIssueBody's LAST heading — reading to "the next `##`" would swallow the footer too). */
function parseRecommendation(issueBody: string): string {
  return /##\s*Recommendation\s*\n([^\n]*)/i.exec(escalationBodyInLegacyOrder(issueBody))?.[1]?.trim() ?? "";
}

/**
 * The answer text {@link appendQuestionAnswer} records for one accepted comment — design (ii).
 * When the reply's own leading words name one of the issue's option labels (case-insensitive,
 * trailing punctuation ignored), the recorded answer is that option's own label, so
 * `operatorVerdictEvidence` (lib/sweep.ts) quotes back exactly the choice the operator made.
 * Otherwise the reply's whole trimmed text is recorded verbatim as the re-dispatch constraint.
 * Exported for a direct, GitHub-free unit test of the selection rule.
 */
export function answerTextFor(replyText: string, issueBody: string): string {
  return optionLabelNamed(replyText, issueBody) ?? replyText.trim();
}

/** Whether a reply is ONLY the option label {@link answerTextFor} records for it (case-insensitive, trailing punctuation
 *  ignored). A reply that names an option and adds text (`revise-pr, but only the test`) is a QUALIFIED answer whose
 *  recorded text is still the bare label, so a reader that acts on the label alone (fix-progress-judge.ts
 *  `unfiledScopeGrant`, #14217) reads this, ledgered as `bare_option`, to tell the two apart. */
function replyIsBareOption(replyText: string, issueBody: string): boolean {
  const label = optionLabelNamed(replyText, issueBody);
  return label !== undefined && replyText.trim().split(/\s+/).length === label.split(/\s+/).length;
}

/** The longest option label named by the reply's leading words, ignoring case and trailing punctuation. */
function optionLabelNamed(replyText: string, issueBody: string): string | undefined {
  const words = replyText.trim().toLowerCase().split(/\s+/);
  return parseOptionLabels(issueBody)
    .sort((a, b) => b.length - a.length)
    .find((label) => {
      const labelWords = label.toLowerCase().split(/\s+/);
      return labelWords.every((word, i) =>
        word === (i === labelWords.length - 1 ? words[i]?.replace(/[.,!:;]+$/, "") : words[i]));
    });
}

/**
 * The answer text {@link appendQuestionAnswer} records for an ACCEPTED `+1`/`-1` reaction on the
 * issue itself — design (i)/(ii). A reaction carries no text of its own to select or record, so
 * both cases record the issue's own `## Recommendation` label: `+1` records it verbatim, exactly
 * like a typed reply naming that option (see {@link answerTextFor}); `-1` records the SAME label
 * prefixed with a plain decline, so `operatorVerdictEvidence`'s downstream constraint (lib/sweep.ts)
 * reads unambiguously as a refusal rather than a second acceptance. `undefined` for any OTHER
 * reaction content (`heart`, `rocket`, …) or an issue with no recoverable recommendation — neither
 * is ever recorded. Exported for a direct, GitHub-free unit test of the selection rule.
 */
export function reactionAnswerText(content: string, issueBody: string): string | undefined {
  const recommendation = parseRecommendation(issueBody);
  if (!recommendation) return undefined;
  if (content === "+1") return recommendation;
  if (content === "-1") return `no — declining "${recommendation}"`;
  return undefined;
}

/** Recorded origins deduplicate answers. Legacy reaction answers also bound when the old thumbs-up
 * acknowledgement could have been posted. Keep the earliest such answer for each task and issue. */
function readRecordedQuestionOrigins(root: string) {
  const path = join(root, "plan", "questions.ndjson");
  const origins = new Set<string>();
  const legacyReactionAnswers = new Map<string, number>();
  if (!existsSync(path)) return { origins, legacyReactionAnswers };
  for (const raw of readFileSync(path, "utf8").split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    try {
      const parsed = JSON.parse(line) as Partial<QuestionAnswerEntry>;
      if (typeof parsed.origin !== "string") continue;
      origins.add(parsed.origin);
      const issue = /^issue#(\d+):reaction:\d+$/.exec(parsed.origin)?.[1];
      if (issue === undefined || parsed.reaction_acknowledgement === "eyes" || typeof parsed.task !== "string") continue;
      const key = `${parsed.task}:${issue}`;
      const ms = Date.parse(parsed.ts ?? "");
      const earliest = Number.isFinite(ms) ? Math.floor(ms / 1000) * 1000 : Number.NEGATIVE_INFINITY;
      legacyReactionAnswers.set(key, Math.min(legacyReactionAnswers.get(key) ?? Number.POSITIVE_INFINITY, earliest));
    } catch {
      // A torn or malformed line leaves the remaining answers readable.
    }
  }
  return { origins, legacyReactionAnswers };
}

/** Record the no-op choice in the answer ledger. These host notices have no task or fix round to steer. */
export function recordFleetDefaultAnswer(
  issue: { issueUrl: string; issueNumber?: number; taskId: string; openedAtMs: number; option: string },
  deps: Pick<EscalateDeps, "ledgerPath" | "runId">,
): boolean {
  const origin = `fleet-default:${issue.issueUrl}`;
  const rows = readLiveLedgerRows(deps.ledgerPath);
  for (const row of rows) {
    if (row.task_id !== issue.taskId || (row.step !== "panel.question_answered" && row.step !== "panel.escalation_replied")) continue;
    if (typeof row.origin === "string" && row.origin.startsWith("fleet-default:")) continue;
    const issueReply = /^issue#(\d+):/.exec(String(row.origin));
    if (issueReply ? Number(issueReply[1]) === issue.issueNumber : Date.parse(String(row.ts)) >= issue.openedAtMs) return false;
  }
  if (rows.some((row) => row.step === "panel.question_answered" && row.origin === origin)) return true;
  if (!appendLedgerWhole(deps.ledgerPath, {
    run_id: deps.runId, task_id: issue.taskId, step: "panel.question_answered",
    issue_url: issue.issueUrl, answer: issue.option, origin, authority: "fleet-default",
    recorded_to_question_store: false,
  })) throw new Error("could not record the fleet default answer");
  return true;
}

/** W1-T8511: the feedback record a `TRIAGE-<feedback id>` escalation grills — any id shape (an `fb-*` capture or a
 *  gardener's `evidence-coverage-*` record), never a path: the id must be one plain file-name segment. */
export function grilledFeedbackId(taskId: string): string | undefined {
  const id = /^TRIAGE-(.+)$/.exec(taskId)?.[1];
  return id !== undefined && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id) && !id.includes("..") ? id : undefined;
}

/** One accepted operator answer on an issue, stored this pass or on an earlier one. */
export interface AcceptedAnswer {
  origin: string;
  text: string;
  namesOption: boolean;
  /** W1-T17969: a reaction on the issue, listed after every comment whatever its time. */
  reaction?: boolean;
}

/** W1-T8511 design step 6: when an issue holds several accepted answers, one whose leading words name one of the issue's
 *  option labels (the match {@link answerTextFor} makes) wins over a prose reply; only when none names an option does the
 *  earliest apply. W1-T17969: of the comments that name an option the NEWEST wins, because a person corrects an answer by
 *  writing another. A reaction carries no text of its own, so it wins only when no comment names an option. */
export function pickFeedbackAnswer<T extends { namesOption: boolean; reaction?: boolean }>(answers: readonly T[]): T | undefined {
  return answers.findLast((a) => a.namesOption && a.reaction !== true) ?? answers.find((a) => a.namesOption) ?? answers[0];
}

/**
 * W1-T17969: the newest option-naming comment, when it was written after a comment answer this question's record already
 * took, and the answer it replaces. `answers` holds only comments that passed the same author check as a first answer,
 * oldest first. A first answer that came from the Console or a reaction has no place in that order, so it is left alone.
 */
export function pickFeedbackCorrection(feedbackId: string, answers: readonly AcceptedAnswer[],
  entries: readonly FeedbackEntry[]): { answer: AcceptedAnswer; replaced: FeedbackEntry } | undefined {
  const comments = answers.filter((a) => a.reaction !== true);
  const carried = new Map(entries.flatMap((e) => typeof e.submission_key === "string" ? [[e.submission_key, e] as const] : []));
  const last = comments.findLastIndex((a) => carried.has(a.origin));
  const replaced = last < 0 ? undefined : carried.get(comments[last]!.origin)!;
  const answer = comments.slice(last + 1).findLast((a) => a.namesOption);
  if (replaced === undefined || answer === undefined) return undefined;
  return replaced.reply_to === feedbackId || replaced.corrects !== undefined ? { answer, replaced } : undefined;
}

/**
 * W1-T8511: apply the picked operator answer to the grilled feedback record through the console's own reply writer
 * ({@link captureFeedbackReply}). Only a record still `grilling` is touched (design step 7); W1-T10789 also qualifies
 * an unchanged older queued `new` capture against canonical `grilling` evidence. A queued record is read
 * first, then the route's own {@link replyRefusalFor} status read over an async origin/main read, both BEFORE any write — so an answered, rejected or
 * otherwise moved record gets no write at all. The answer's origin is the reply's `submission_key`, so a second pass
 * finds it and writes nothing (design step 3). Returns the ledger row to write: `feedback_applied` on a write,
 * `feedback_unreadable` when a store could not be read, and undefined when there is nothing to apply.
 */
async function applyGrilledFeedbackAnswer(
  feedback: Pick<PanelGraphDeps, "root" | "inboxRoot" | "feedbackLand">,
  issue: OpenIssue,
  taskId: string,
  answers: readonly AcceptedAnswer[],
): Promise<({ step: string; task_id: string } & Record<string, unknown>) | undefined> {
  const feedbackId = grilledFeedbackId(taskId);
  const picked = pickFeedbackAnswer(answers);
  if (feedbackId === undefined || picked === undefined) return undefined;
  const base = { task_id: taskId, feedback_id: feedbackId, origin: picked.origin, issue_url: issue.url };
  try {
    const queued = readQueuedFeedbackRecords(feedback.inboxRoot);
    const queuedRecord = queued.get(feedbackEntryRepoPath(feedbackId));
    if (queuedRecord !== undefined && queuedRecord.status !== "grilling" && queuedRecord.status !== "new") {
      return captureCorrection(feedback, feedbackId, answers, base);
    }
    // The route's own status read, fed origin/main's blob read off the loop (a rejection reads as unreadable).
    const mainBlob = await hostWorktreeGitAsync(feedback.root, ["show", `origin/main:${feedbackEntryRepoPath(feedbackId)}`])
      .catch((error: unknown) => ({ unreadable: error }));
    // An unchanged older capture may precede canonical grilling. It is never sufficient
    // evidence on its own: missing/invalid main must refuse this new path, not fall back.
    const continuation = queuedRecord?.status === "new" && typeof mainBlob === "string"
      ? qualifyCanonicalGrillContinuation(feedback.root, feedback.inboxRoot, feedbackId, queuedRecord, parseYaml(mainBlob))
      : undefined;
    if (queuedRecord?.status === "new" && continuation === undefined) {
      return { ...base, step: "escalation_answer.feedback_unreadable",
        reason: "canonical grill continuation refused: older capture does not match a verified canonical grilling target" };
    }
    if (replyRefusalFor(feedback.root, feedbackId, queued, () => {
      if (typeof mainBlob !== "string") throw mainBlob.unreadable;
      return mainBlob;
    })) return captureCorrection(feedback, feedbackId, answers, base);
    if (findFeedbackBySubmissionKey(feedback.root, picked.origin, feedback.inboxRoot)) return undefined;
    const { entry, landingError } = captureFeedbackReply(feedback, {
      text: picked.text, replyTo: feedbackId, submissionKey: picked.origin, origin: "issue",
    }, continuation, (root, opts) => stageFeedbackCapture(root, feedback.inboxRoot, opts).entry);
    return { ...base, step: "escalation_answer.feedback_applied", reply_id: entry.id, answer: picked.text,
      ...(landingError === undefined ? { landing: "queued" } : { landing_error: landingError }) };
  } catch (error) {
    return { ...base, step: "escalation_answer.feedback_unreadable", reason: String((error as Error)?.message ?? error) };
  }
}

/**
 * W1-T17969: capture a correcting answer as a `new` entry that replies to the answer it replaces, so triage reads both.
 * Writes nothing else: the question's record and the replaced answer keep their state, and so does any work filed from it.
 * The comment's origin is the submission key, so a second pass finds the entry and writes nothing.
 */
function captureCorrection(feedback: Pick<PanelGraphDeps, "root" | "inboxRoot">, feedbackId: string, answers: readonly AcceptedAnswer[],
  base: { task_id: string; feedback_id: string; issue_url: string }): ({ step: string; task_id: string } & Record<string, unknown>) | undefined {
  if (answers.filter((a) => a.reaction !== true).length < 2) return undefined;
  // A queued copy is newer than the checkout's, and an entry the queue alone holds is not on main yet.
  const entries = new Map(listFeedback(feedback.root).map((e) => [e.id, e]));
  for (const e of readQueuedFeedbackRecords(feedback.inboxRoot).values()) entries.set(String(e.id), e as unknown as FeedbackEntry);
  const found = pickFeedbackCorrection(feedbackId, answers, [...entries.values()]);
  if (found === undefined) return undefined;
  const { answer, replaced } = found;
  const { entry, error } = stageFeedbackCapture(feedback.root, feedback.inboxRoot, {
    raw: `[answer to feedback#${replaced.id}] ${answer.text}`, origin: "issue", replyTo: replaced.id, corrects: replaced.id, submissionKey: answer.origin,
  });
  return { ...base, origin: answer.origin, step: "escalation_answer.feedback_applied", reply_id: entry.id, corrects: replaced.id,
    replaced_status: replaced.status, answer: answer.text, ...(error === undefined ? { landing: "queued" } : { landing_error: error }) };
}

export interface EscalationAnswerResult {
  /** New repository-owner replies landed in `plan/questions.ndjson` this pass. */
  accepted: number;
  /** Comments seen this pass whose author was not the repository owner (or was a bot), and +1 reactions refused as
   *  unattributed fleet acknowledgements — counted, never read into a prompt. */
  ignored: number;
  /** Reads that FAILED this pass (the issue list, or one issue's comments) — kept apart from
   *  "nothing new", which is `accepted: 0` with this at 0. */
  unreadable: number;
  /** Details of reaction permission failures for the sweep's unreadable-read log. */
  reactionPermissionFailures?: Array<{ issue_url: string; author_login: string; reason: string }>;
}

interface RefusalHistory {
  login: string;
  reason: string;
  origins: Map<string, { issue: string; passes: Set<string> }>;
  excluded: Set<string>;
  alarm?: string;
}

function observeRefusal(groups: Map<string, RefusalHistory>, row: Record<string, unknown>): void {
  if (row.step === "panel.question_answered" && typeof row.author_login === "string") {
    for (const group of groups.values()) {
      if (group.login !== row.author_login.toLowerCase()) continue;
      group.excluded = new Set(group.origins.keys());
      group.alarm = undefined;
    }
    return;
  }
  const login = row.step === "escalation_answer.refusal_alarm" ? row.login : row.author_login;
  if (typeof login !== "string" || !/^[a-z\d](?:[a-z\d-]{0,38})$/i.test(login) ||
      (row.reason !== "not-owner" && row.reason !== "not-configured-operator") ||
      (typeof row.author_type === "string" && row.author_type.toLowerCase() === "bot")) return;
  const normalized = login.toLowerCase();
  const key = `${normalized}:${row.reason}`;
  const group: RefusalHistory = groups.get(key) ?? { login: normalized, reason: row.reason, origins: new Map(), excluded: new Set() };
  groups.set(key, group);
  if (row.step === "escalation_answer.refusal_alarm") {
    if (row.status === "closed") {
      group.excluded = new Set(Array.isArray(row.origins) ? row.origins as string[] : group.origins.keys());
      group.alarm = undefined;
    } else if (typeof row.issue_url === "string") group.alarm = row.issue_url;
    return;
  }
  if (row.step !== "escalation_answer.ignored" || typeof row.origin !== "string") return;
  const issueNumber = /^issue#(\d+):comment:\d+$/.exec(row.origin)?.[1];
  if (!issueNumber) return;
  const entry = group.origins.get(row.origin) ?? { issue: `issue#${issueNumber}`, passes: new Set<string>() };
  if (typeof row.issue_url === "string") entry.issue = row.issue_url;
  const pass = row.pass_id ?? row.run_id;
  if (typeof pass === "string") entry.passes.add(pass);
  group.origins.set(row.origin, entry);
}

async function raiseRefusalAlarms(
  history: Record<string, unknown>[], current: Record<string, unknown>[],
  issues: AsyncIssueGateway, deps: LedgerWriterDeps, runId: string,
): Promise<number> {
  const writeLedger = deps.writeLedger ?? appendLedger;
  const groups = new Map<string, RefusalHistory>();
  for (const row of history.sort((a, b) => String(a.ts ?? "").localeCompare(String(b.ts ?? "")))) observeRefusal(groups, row);
  const active = [...groups.values()].filter(group => group.alarm !== undefined);
  let open: OpenIssue[] = [];
  if (groups.size > 0 || current.some(row => row.step === "escalation_answer.ignored" && row.reason !== "bot" && row.reason !== "reaction-not-admin")) {
    try {
      if (!issues.listOpen) throw new Error("refusal alarm gateway cannot read open issues");
      open = await issues.listOpen("needs-human");
      for (const group of active) {
        if (open.some(issue => issue.url === group.alarm)) continue;
        const row = { step: "escalation_answer.refusal_alarm", run_id: runId, task_id: `ESCALATION-ANSWERS:${group.login}`, login: group.login,
          reason: group.reason, comments: group.origins.size, issue_url: group.alarm,
          status: "closed", origins: [...group.origins.keys()] };
        writeLedger(deps.ledgerPath, row);
        observeRefusal(groups, row);
      }
    } catch (error) {
      writeLedger(deps.ledgerPath, { step: "escalation_answer.refusal_alarm_unreadable", run_id: runId, task_id: "ESCALATION-ANSWERS",
        reason: String((error as Error).message ?? error) });
      return 1;
    }
  }
  for (const row of current) observeRefusal(groups, row);
  for (const group of groups.values()) {
    if (group.alarm !== undefined) continue;
    const comments = [...group.origins].filter(([origin]) => !group.excluded.has(origin));
    const passes = new Set(comments.flatMap(([, entry]) => [...entry.passes]));
    if (comments.length < 3 && passes.size < 2) continue;
    const recommendation = "configure the human operator";
    const alarm: Escalation = {
      class: "MANUAL", taskId: `ESCALATION-ANSWERS:${group.login}`, runId,
      summary: `answers from ${group.login} keep being ignored`,
      detail: `${group.login} was refused on ${comments.length} distinct comments (${group.reason}).\n` +
        `Issues commented on: ${[...new Set(comments.map(([, entry]) => entry.issue))].join(", ")}.\n` +
        "To admit this human as the operator, set operatorGithubLogins in config.json. Without a configured list, " +
        "the repository-owner rule accepts only a non-bot OWNER comment or a repository admin's comment, " +
        "and an organization's admin comments as MEMBER. Verify the login before configuring it.",
      options: [{ label: recommendation, detail: "Verify the login and add it to operatorGithubLogins in config.json." },
        { label: "keep refusing this login", detail: "Leave the authority configuration unchanged and close this alarm." }],
      recommendation,
      consequence: "These replies will remain ignored and the questions they answer will remain unanswered.",
    };
    const issueUrl = await tryEscalateAsync(alarm, { issues: { ...issues, listOpen: () => open }, ledgerPath: deps.ledgerPath, runId });
    if (issueUrl !== null) {
      writeLedger(deps.ledgerPath, { step: "escalation_answer.refusal_alarm", run_id: runId, task_id: alarm.taskId,
        login: group.login, reason: group.reason, comments: comments.length, issue_url: issueUrl });
      if (!open.some(issue => issue.url === issueUrl)) open.push({ number: Number(issueUrl.split("/").at(-1)),
        url: issueUrl, title: escalationIssueTitle(alarm), body: renderIssueBody(alarm) });
    }
  }
  return 0;
}

/**
 * W1-T11262: the refusal history readEscalationAnswers folds. OBSERVED 2026-11-03 on the Azure host: the full
 * sweep's escalation_answers stage took 331-2,066 s, walking and decompressing about 750 rotations for these three
 * steps on every pass. The slice reader keeps a durable digest per rotation and reads only new live bytes.
 */
export const ESCALATION_ANSWER_HISTORY_SLICE: EscalationTriageSlice = {
  holder: "escalation-answers.refusal-history",
  steps: ["escalation_answer.ignored", "escalation_answer.refusal_alarm", "panel.question_answered"],
  project: projectRefusalHistoryRow, version: "2",
};

/** W1-T19176: refusals no decision reads, so each origin is ledgered once. */
const LEDGERED_ONCE_REASONS = new Set<unknown>(["bot", "fleet-authored", "fleet-acknowledgement-unattributed", "reaction-not-admin"]);

/**
 * A {@link LEDGERED_ONCE_REASONS} refusal is read only for its origin ({@link rememberBotIgnored}); {@link observeRefusal}
 * drops it. OBSERVED 2026-12-16 on the Azure host: 328,963 of the slice's 332,367 ignored rows were bot rows, from the
 * re-ledgering W1-T10335 ended, held whole (174 MB) for the life of the process.
 */
function projectRefusalHistoryRow(row: Record<string, unknown>): Record<string, unknown> {
  if (row.step !== "escalation_answer.ignored" || !LEDGERED_ONCE_REASONS.has(row.reason)) return row;
  const { step, ts, reason, origin } = row;
  return { step, ts, reason, origin };
}

/**
 * W1-T10335: the bot comments this process has ledgered as ignored, by origin, oldest first. A bot's refusal is read by
 * no decision ({@link observeRefusal} drops it), so it is ledgered once per origin, not on every pass. OBSERVED
 * 2026-10-17..21: 7,460 rows for 147 bot comments, one re-ignored 193 times. Bounded; an evicted origin is
 * ledgered once more at most. Held per ledger path.
 */
const BOT_IGNORED_ORIGINS_MAX = 10_000;
interface CompleteIssueRead {
  key: string;
  comments: EscalationIssueComment[];
  reactions: EscalationIssueReaction[];
}
// The daemon shares a ledger across repository gateways; one repository's list must not evict another's reads.
const completeReadsByLedger = new Map<string, WeakMap<EscalationAnswerGateway, Map<string, CompleteIssueRead>>>();
const botIgnoredByLedger = new Map<string, Set<string>>();
function botIgnoredOrigins(ledgerPath: string): Set<string> {
  let origins = botIgnoredByLedger.get(ledgerPath);
  if (!origins) botIgnoredByLedger.set(ledgerPath, origins = new Set());
  return origins;
}
function rememberBotIgnored(origins: Set<string>, origin: string): void {
  origins.delete(origin);
  origins.add(origin);
  if (origins.size > BOT_IGNORED_ORIGINS_MAX) origins.delete(origins.values().next().value as string);
}

/**
 * W1-T13710: each issue's comments as last read, with the count its list row gave then, and the since of the next
 * walk. Held per gateway (the daemon builds one per repository) for the process lifetime.
 */
interface KeptCommentReads {
  since?: string;
  issues: Map<string, { listed: number; comments: EscalationIssueComment[] }>;
}
const keptCommentReadsByGateway = new WeakMap<EscalationAnswerGateway, KeptCommentReads>();
function keptCommentReads(gateway: EscalationAnswerGateway): KeptCommentReads {
  let kept = keptCommentReadsByGateway.get(gateway);
  if (!kept) keptCommentReadsByGateway.set(gateway, kept = { issues: new Map() });
  return kept;
}

/** W1-T13710: the issues the since read names, or undefined when this walk may skip none. */
async function issuesNamedSince(gateway: EscalationAnswerGateway, kept: KeptCommentReads): Promise<Set<number> | undefined> {
  if (!gateway.listCommentsSince) return undefined;
  const since = kept.since;
  let read: CommentsSinceRead;
  try {
    read = await gateway.listCommentsSince(since);
  } catch {
    return undefined; // deliberate: a failed since read reads every issue and keeps the previous since
  }
  if (read.newestUpdatedAt !== undefined) kept.since = read.newestUpdatedAt;
  return since === undefined || read.issueNumbers === undefined ? undefined : new Set(read.issueNumbers);
}

let escalationAnswerHistoryReader: EscalationTriageHistoryReader | undefined;
/** Created on first use: sweep.ts and this module import each other, so nothing of sweep.ts runs at load. */
export function escalationAnswerHistory(): EscalationTriageHistoryReader {
  return escalationAnswerHistoryReader ??= createEscalationTriageHistoryReader({ slice: ESCALATION_ANSWER_HISTORY_SLICE });
}

export const ESCALATION_ANSWER_STAGES = [
  "refusal_history_read", "refusal_history_fold", "recorded_origins", "answer_parse",
  "answer_landing", "feedback", "refusal_alarm",
] as const;
type EscalationAnswerStage = (typeof ESCALATION_ANSWER_STAGES)[number];

/**
 * Poll every OPEN needs-question issue for a NEW repository-owner reply, and land each accepted
 * one in `plan/questions.ndjson` — the exact store {@link "./worker.js".appendQuestionAnswer}
 * already writes, which `operatorVerdictEvidence` (lib/sweep.ts) already reads each sweep pass.
 * A failed read degrades only its own slice (the whole list, or one issue) and is counted in
 * `unreadable`; a failed reaction never un-lands an answer. `root` holds the question store.
 */
export async function readEscalationAnswers(
  root: string,
  runId: string,
  gateway: EscalationAnswerGateway,
  // W1-T8511: `feedback`, when set, ALSO answers the grilled feedback record a `TRIAGE-<id>` issue names.
  deps: LedgerWriterDeps & { feedback?: Pick<PanelGraphDeps, "root" | "inboxRoot" | "feedbackLand">;
    /** W1-T11262: the refusal-history reader; absent, the process-wide {@link ESCALATION_ANSWER_HISTORY_SLICE} reader. */
    history?: EscalationTriageHistoryReader },
  clock: Clock = systemClock,
): Promise<EscalationAnswerResult> {
  const current: Record<string, unknown>[] = [];
  let ledgerWritable = true;
  let stageFailure: Error | undefined;
  const writeLedger: typeof appendLedger = (path, row) => {
    current.push(row);
    try { (deps.writeLedger ?? appendLedger)(path, row); }
    catch (error) { ledgerWritable = false; throw error; }
  };
  const passId = randomUUID();
  let accepted = 0;
  let ignored = 0;
  let unreadable = 0;
  const reactionPermissionFailures: NonNullable<EscalationAnswerResult["reactionPermissionFailures"]> = [];
  const stageMs = Object.fromEntries(ESCALATION_ANSWER_STAGES.map(name => [name, 0])) as Record<EscalationAnswerStage, number>;
  let stage: EscalationAnswerStage = "refusal_history_read";
  let stageStarted = performance.now();
  const enterStage = (next: EscalationAnswerStage) => {
    const now = performance.now();
    stageMs[stage] += now - stageStarted;
    stage = next;
    stageStarted = now;
  };
  const reads = { listOpen: 1, listCommentsSince: 0, listComments: 0, listReactions: 0, isRepoAdmin: 0 };
  const issuesRead: string[] = [], unchanged: string[] = [];
  let readers = completeReadsByLedger.get(deps.ledgerPath);
  if (!readers) completeReadsByLedger.set(deps.ledgerPath, readers = new WeakMap());
  let complete = readers.get(gateway);
  if (!complete) readers.set(gateway, complete = new Map());
  let listMs = 0;
  let issues: ListedIssue[] = [];
  const passRow = () => writeLedger(deps.ledgerPath, {
    step: "escalation_answers.pass", run_id: runId, task_id: "ESCALATION-ANSWERS", pass_id: passId,
    open_issues: issues.map(issue => issue.url), issues_read: issuesRead, skipped_unchanged: unchanged,
    github_reads: reads, list_ms: listMs, stage_ms: stageMs,
  });
  const listStarted = performance.now();
  try {
    issues = await gateway.listOpen(NEEDS_QUESTION_LABEL);
  } catch {
    complete.clear();
    listMs = performance.now() - listStarted;
    passRow();
    return { accepted, ignored, unreadable: 1 }; // the list itself was unreadable this pass
  }
  listMs = performance.now() - listStarted;
  const kept = keptCommentReads(gateway);
  const open = new Set(issues.map(issue => issue.url));
  for (const issueUrl of kept.issues.keys()) if (!open.has(issueUrl)) kept.issues.delete(issueUrl);
  for (const url of complete.keys()) if (!open.has(url)) complete.delete(url);
  if (gateway.listCommentsSince) reads.listCommentsSince++;
  const namedSince = await issuesNamedSince(gateway, kept);
  stageStarted = performance.now();
  try {
    const history: Record<string, unknown>[] = [];
    const botIgnored = botIgnoredOrigins(deps.ledgerPath);
    let historyReadable = true;
    if (gateway.refusalIssues) {
      const read = await (deps.history ?? escalationAnswerHistory())(dirname(deps.ledgerPath));
      historyReadable = read.ok;
      enterStage("refusal_history_fold");
      // W1-T13254: one push per row, never a spread call, which overflows past ~130,000 rows. A copy, because
      // raiseRefusalAlarms sorts the history in place and must not reorder the reader's cached array.
      if (historyReadable) for (const row of read.rows) history.push(row);
      for (const row of history) {
        if (row.step === "escalation_answer.ignored" && LEDGERED_ONCE_REASONS.has(row.reason) && typeof row.origin === "string") rememberBotIgnored(botIgnored, row.origin);
      }
      if (!historyReadable) {
        unreadable++;
        writeLedger(deps.ledgerPath, { step: "escalation_answer.refusal_alarm_unreadable", run_id: runId, task_id: "ESCALATION-ANSWERS",
          reason: "unreadable ledger history" });
      }
    }
    enterStage("recorded_origins");
    const { origins: recordedOrigins, legacyReactionAnswers } = readRecordedQuestionOrigins(root);
    enterStage("answer_parse");
    /** Land one ACCEPTED answer (a comment or a reaction) in the shared store — design (ii)'s "one
     *  sink, whichever channel answered", now three channels deep. */
    const landAnswer = async (taskId: string, origin: string, answer: string, authorLogin: string, subject?: FeedbackAdmissionSubject,
      replyFields: { bare_option?: boolean } = {}, authority?: "repository-admin", reactionAcknowledgement?: "eyes") => {
      enterStage("answer_landing");
      const observation = gateway.admission === undefined || subject === undefined ? undefined
        : await observeFeedbackSource(gateway.admission, subject, "question-answer", (step, fields) =>
          writeLedger(deps.ledgerPath, { ...fields, step, run_id: runId, task_id: taskId }), gateway.sourceRead, clock);
      const contribution = gateway.admission === undefined ? undefined : {
        kind: subject?.kind ?? "unresolved", source_ref: subject?.sourceRef ?? origin,
        ...(subject === undefined ? {} : { subject: structuredClone(subject) }),
        admission: observation?.decision ?? { outcome: "unknown", reason: "lineage-unreadable" },
      };
      const recordedToQuestionStore = appendQuestionAnswer(root, { ts: clock.iso(), task: taskId, answer, origin,
        ...(reactionAcknowledgement === undefined ? {} : { reaction_acknowledgement: reactionAcknowledgement }),
        ...(contribution === undefined ? {} : { contribution }) });
      writeLedger(deps.ledgerPath, {
        run_id: runId,
        task_id: taskId,
        step: "panel.question_answered",
        answer,
        origin,
        author_login: authorLogin,
        authority: authority ?? (gateway.operatorLogins === undefined ? "repository-owner" : "configured-operator"),
        flows_to: "plan/questions.ndjson",
        recorded_to_question_store: recordedToQuestionStore,
        ...replyFields,
        ...(contribution === undefined ? {} : { contribution }),
      });
      accepted++;
      recordedOrigins.add(origin);
    };
    issueLoop: for (const issue of issues) {
      const taskId = escalationTaskId(issue.body);
      if (!taskId) continue; // an issue with no recoverable task referent steers nothing
      const key = gateway.changeKey?.(issue.number, issue.url);
      const previous = complete.get(issue.url);
      const cached = key !== undefined && previous?.key === key ? previous : undefined;
      complete.delete(issue.url);
      if (cached) unchanged.push(issue.url);
      else issuesRead.push(issue.url);
      const unreadableBefore = unreadable;
      let comments: EscalationIssueComment[];
      const keptRead = kept.issues.get(issue.url);
      const listed = issue.listedComments;
      try {
        if (cached) comments = cached.comments;
        else if (listedNone(listed)) comments = [];
        else if (key === undefined && namedSince !== undefined && keptRead !== undefined && keptRead.listed === listed && !namedSince.has(issue.number)) {
          comments = keptRead.comments;
        } else {
          kept.issues.delete(issue.url);
          reads.listComments++;
          comments = await gateway.listComments(issue.number, issue.url);
          if (gateway.listCommentsSince && Number.isSafeInteger(listed)) kept.issues.set(issue.url, { listed: listed as number, comments });
        }
      } catch {
        unreadable++; // counted, then just this issue is skipped this pass
        continue;
      }
      // Resolve reaction permissions before landing answers so an unreadable permission defers the issue.
      let reactions: EscalationIssueReaction[] = [];
      const ownerLogin = gateway.operatorLogins === undefined
        ? (gateway.ownerLoginForIssue?.(issue.url) ?? gateway.ownerLogin)?.toLowerCase()
        : undefined;
      const reactionRefusal = (reaction: EscalationIssueReaction) => operatorRefusal(reaction, gateway.operatorLogins,
        reaction.authorLogin.toLowerCase() === ownerLogin);
      if (gateway.listReactions && (ownerLogin || gateway.operatorLogins !== undefined || gateway.isRepoAdmin)) {
        try {
          if (cached) reactions = cached.reactions;
          else if (!listedNone(issue.listedReactions)) {
            reads.listReactions++;
            reactions = await gateway.listReactions(issue.number, issue.url);
          }
        } catch {
          unreadable++; // comment answers can still land when only the reaction list is unreadable
        }
      }
      const adminReactions = new Set<EscalationIssueReaction>();
      const adminReadRefused = new Set<EscalationIssueReaction>();
      const legacyAnswerAt = legacyReactionAnswers.get(`${taskId}:${issue.number}`);
      // W1-T19176: the old writer posted +1 after recording a reaction answer and kept neither its id nor its author,
      // so a +1 from then on may be the fleet's own, under any human login it once ran as.
      // Sole-vote harm of refusing it: 0, measured 2026-12-26 (docs/forensics/reaction-provenance.md).
      const isUnattributedAcknowledgement = (reaction: EscalationIssueReaction): boolean => {
        if (reaction.content !== "+1" || legacyAnswerAt === undefined) return false;
        const createdAt = Date.parse(reaction.createdAt ?? "");
        return !Number.isFinite(createdAt) || createdAt >= legacyAnswerAt;
      };
      if (gateway.operatorLogins === undefined && gateway.isRepoAdmin) {
        for (const reaction of reactions) {
          if (reactionRefusal(reaction) !== "not-owner" || !reaction.authorLogin ||
              !reactionAnswerText(reaction.content, issue.body ?? "")) continue;
          if (isUnattributedAcknowledgement(reaction)) continue; // no permission read, no admin authority
          try {
            reads.isRepoAdmin++;
            const admin = await gateway.isRepoAdmin(reaction.authorLogin, issue.url);
            if (admin === true) adminReactions.add(reaction);
            else if (admin === false) adminReadRefused.add(reaction);
          } catch (error) {
            unreadable++;
            reactionPermissionFailures.push({
              issue_url: issue.url,
              author_login: reaction.authorLogin,
              reason: String((error as Error)?.message ?? error),
            });
            continue issueLoop;
          }
        }
      }
      // W1-T8511: every accepted operator answer on this issue, new or already stored, for the feedback record.
      const acceptedAnswers: AcceptedAnswer[] = [];
      for (const comment of comments) {
        const origin = `issue#${issue.number}:comment:${comment.id}`;
        let refusal: string | undefined = operatorRefusal(comment, gateway.operatorLogins, comment.authorAssociation === "OWNER");
        if (refusal !== "bot" && isFleetAuthoredText(comment.body)) refusal = "fleet-authored";
        let authority: "repository-admin" | undefined;
        // Only an organization MEMBER or a COLLABORATOR can hold admin; a public commenter costs no permission read.
        if ((refusal === "not-owner" || refusal === "not-configured-operator") && gateway.isRepoAdmin &&
            (comment.authorAssociation === "MEMBER" || comment.authorAssociation === "COLLABORATOR")) {
          // W1-T13223: a repository admin is the operator, whatever GitHub's association or the configured list says.
          let admin: boolean;
          try {
            reads.isRepoAdmin++;
            admin = await gateway.isRepoAdmin(comment.authorLogin, issue.url);
          } catch {
            // deliberate: an unreadable permission is neither an acceptance nor a refusal, so the
            // comment is counted unreadable, left unledgered, and read again next pass.
            unreadable++;
            continue;
          }
          if (admin) { refusal = undefined; authority = "repository-admin"; }
        }
        const accepted = (): void => {
          const text = comment.body.trim();
          if (text) acceptedAnswers.push({ origin, text, namesOption: optionLabelNamed(text, issue.body ?? "") !== undefined });
        };
        if (recordedOrigins.has(origin)) { // design (ii): idempotent per comment id
          if (refusal === undefined) accepted();
          continue;
        }
        if (refusal !== undefined) {
          ignored++;
          if (refusal === "bot" || refusal === "fleet-authored") {
            if (botIgnored.has(origin)) continue; // W1-T10335: already ledgered; still counted in `ignored`
            rememberBotIgnored(botIgnored, origin);
          }
          writeLedger(deps.ledgerPath, {
            run_id: runId,
            task_id: taskId,
            step: "escalation_answer.ignored",
            origin,
            author_association: comment.authorAssociation,
            author_login: comment.authorLogin,
            author_type: comment.authorType,
            issue_url: issue.url,
            pass_id: passId,
            reason: refusal,
          });
          continue;
        }
        const answer = answerTextFor(comment.body, issue.body ?? "");
        if (!answer) continue;
        await landAnswer(taskId, origin, answer, comment.authorLogin, comment.sourceSubject,
          { bare_option: replyIsBareOption(comment.body, issue.body ?? "") }, authority);
        enterStage("answer_parse");
        accepted();
        try {
          gateway.reactPlusOne(comment.id, issue.url);
        } catch {
          // best-effort acknowledgement — a failed reaction never un-lands the answer.
        }
      }
      // W1-T4676: reactions on the ISSUE itself — optional surface, see the gateway's own header.
      for (const reaction of reactions) {
        const origin = `issue#${issue.number}:reaction:${reaction.id}`;
        const authority = adminReactions.has(reaction) ? "repository-admin" : undefined;
        if (adminReadRefused.has(reaction)) {
          ignored++;
          if (botIgnored.has(origin)) continue;
          rememberBotIgnored(botIgnored, origin);
          writeLedger(deps.ledgerPath, {
            run_id: runId,
            task_id: taskId,
            step: "escalation_answer.ignored",
            origin,
            author_login: reaction.authorLogin,
            author_type: reaction.authorType,
            issue_url: issue.url,
            pass_id: passId,
            reason: "reaction-not-admin",
          });
          continue;
        }
        if (authority === undefined && reactionRefusal(reaction) !== undefined) continue;
        const answer = reactionAnswerText(reaction.content, issue.body ?? "");
        if (!answer) continue;
        const namesOption = reaction.content === "+1";
        if (recordedOrigins.has(origin)) { // design (ii): idempotent per reaction id
          acceptedAnswers.push({ origin, text: answer, namesOption, reaction: true });
          continue;
        }
        // Every login that could answer here: the owner, and (W1-T19176, operator ruling 2026-12-26) each listed operator.
        if (isUnattributedAcknowledgement(reaction)) {
          ignored++;
          if (botIgnored.has(origin)) continue;
          rememberBotIgnored(botIgnored, origin);
          writeLedger(deps.ledgerPath, {
            run_id: runId,
            task_id: taskId,
            step: "escalation_answer.ignored",
            origin,
            author_login: reaction.authorLogin,
            author_type: reaction.authorType,
            issue_url: issue.url,
            pass_id: passId,
            reason: "fleet-acknowledgement-unattributed",
          });
          continue;
        }
        await landAnswer(taskId, origin, answer, reaction.authorLogin, reaction.sourceSubject, {}, authority, "eyes");
        enterStage("answer_parse");
        acceptedAnswers.push({ origin, text: answer, namesOption, reaction: true });
        try {
          gateway.acknowledgeIssueReaction?.(issue.number, issue.url);
        } catch {
          // best-effort acknowledgement — a failed reaction never un-lands the answer.
        }
      }
      // W1-T8511: the question-store write above is unchanged; a feedback GRILL issue ALSO answers its record.
      enterStage("feedback");
      if (deps.feedback) {
        const row = await applyGrilledFeedbackAnswer(deps.feedback, issue, taskId, acceptedAnswers);
        if (row) writeLedger(deps.ledgerPath, { ...row, run_id: runId });
      }
      enterStage("answer_parse");
      const commentsComplete = !Number.isSafeInteger(listed) || comments.length === listed;
      const reactionsComplete = !Number.isSafeInteger(issue.listedReactions) || reactions.length === issue.listedReactions;
      if (key !== undefined && unreadable === unreadableBefore && commentsComplete && reactionsComplete) {
        complete.set(issue.url, { key, comments, reactions });
      }
    }
    enterStage("refusal_alarm");
    if (gateway.refusalIssues && historyReadable) {
      unreadable += await raiseRefusalAlarms(history, current, gateway.refusalIssues, deps, runId);
    }
    return { accepted, ignored, unreadable, ...(reactionPermissionFailures.length > 0 ? { reactionPermissionFailures } : {}) };
  } catch (error) {
    let kind = "non-Error";
    try {
      if (error instanceof RangeError) {
        kind = "RangeError";
        if (error.message === "Maximum call stack size exceeded") kind = "Maximum call stack size exceeded";
      } else if (error instanceof TypeError) kind = "TypeError";
      else if (error instanceof SyntaxError) kind = "SyntaxError";
      else if (error instanceof Error) kind = "Error";
    } catch {
      // An unobservable class/message keeps the finite classification reached so far.
      // The reader still rejects below; an accessor's own payload must never escape.
    }
    complete.clear();
    stageFailure = new Error(`escalation answers failed at stage ${stage}: ${kind}`);
    throw stageFailure;
  } finally {
    enterStage(stage);
    if (ledgerWritable) {
      try { passRow(); }
      catch (error) {
        // Telemetry must not replace the stage failure that the sweep watches.
        throw stageFailure ?? error;
      }
    }
  }
}

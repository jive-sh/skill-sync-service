import type {
  AccountIdentity,
  AccountKey,
  AccountLimits,
  AccountUsage,
  AccountView,
  LocalUse,
  LocalUseTotal,
  MachineAccountReading,
  MachineAccountView,
  Money,
  SessionUse,
  UsageWindow,
} from "@jive-sh/skill-sync";
import { Option, Predicate, Schema } from "effect";

/**
 * Checks the account usage a daemon sends before the hub keeps it.
 *
 * The daemon is authenticated, but what it sends is kept on its connection, which holds at most 16 KiB,
 * and is shown to every dashboard. So every field is checked for type, every string and list is bounded,
 * and an entry that fails is dropped: one bad entry must not hide the machine's other accounts. Entries in
 * the shape daemons before 0.5.0 sent fail too; those daemons upgrade themselves within minutes.
 */

const MAX_ACCOUNTS = 32;
const MAX_WINDOWS = 6;
/** Claude Code keeps 30 days of sessions; the busiest account seen had a few hundred. */
const MAX_SESSIONS = 5_000;

const IdentityWireSchema = Schema.Struct({
  id: Schema.String,
  email: Schema.String,
  plan: Schema.OptionFromNullOr(Schema.String),
});
const encodeIdentity = Schema.encodeSync(IdentityWireSchema);

const NullableIdentityField = Schema.encodeSync(
  Schema.Struct({
    identity: Schema.OptionFromNullOr(
      Schema.Struct({
        id: Schema.String,
        email: Schema.String,
        plan: Schema.NullOr(Schema.String),
      }),
    ),
  }),
);

const WindowWireSchema = Schema.Struct({
  name: Schema.String,
  minutes: Schema.OptionFromNullOr(Schema.Finite),
  usedPercent: Schema.Finite,
  resetsAt: Schema.OptionFromNullOr(Schema.Finite),
});
const encodeWindow = Schema.encodeSync(WindowWireSchema);

const MoneyWireSchema = Schema.Struct({
  amountMinor: Schema.Finite,
  currency: Schema.String,
  exponent: Schema.Int,
});

const SpentWireSchema = Schema.Struct({
  used: MoneyWireSchema,
  limit: Schema.OptionFromNullOr(MoneyWireSchema),
});
const encodeSpent = Schema.encodeSync(SpentWireSchema);

const ProviderFieldSchema = Schema.Struct({
  provider: Schema.OptionFromNullOr(Schema.Literal("bedrock")),
});
const encodeProvider = Schema.encodeSync(ProviderFieldSchema);

const NullableStringSchema = Schema.OptionFromNullOr(Schema.String);
const NullableFiniteSchema = Schema.OptionFromNullOr(Schema.Finite);
const NullableProviderSchema = Schema.OptionFromNullOr(Schema.Literal("bedrock"));

export function accountsFrom(raw: unknown): AccountUsage[] {
  if (!Array.isArray(raw)) return [];
  const entries: unknown[] = raw.slice(0, MAX_ACCOUNTS);
  return entries.flatMap((entry): AccountUsage[] =>
    Option.match(accountFrom(entry), {
      onNone: () => [],
      onSome: (account) => [account],
    }),
  );
}

function accountFrom(raw: unknown): Option.Option<AccountUsage> {
  if (!Predicate.isObject(raw)) return Option.none();
  const tool: unknown = raw["tool"];
  const home: unknown = raw["home"];
  if ((tool !== "claude" && tool !== "codex" && tool !== "grok") || typeof home !== "string") return Option.none();
  const rawIdentity: unknown = raw["identity"];
  const maybeIdentityOpt = Option.fromNullOr(rawIdentity);
  let maybeIdentity: Option.Option<AccountIdentity> = Option.none();
  if (Option.isSome(maybeIdentityOpt)) {
    const maybeDecoded = identityFrom(maybeIdentityOpt.value);
    if (Option.isNone(maybeDecoded)) return Option.none();
    maybeIdentity = maybeDecoded;
  }
  const maybeLimits = limitsFrom(raw["limits"]);
  const maybeLocal = localFrom(raw["local"]);
  if (Option.isNone(maybeLimits) || Option.isNone(maybeLocal)) return Option.none();
  return Option.some({
    tool,
    home: home.slice(0, 80),
    ...NullableIdentityField({ identity: maybeIdentity }),
    limits: maybeLimits.value,
    local: maybeLocal.value,
  });
}

function identityFrom(raw: unknown): Option.Option<AccountIdentity> {
  if (!Predicate.isObject(raw)) return Option.none();
  const id: unknown = raw["id"];
  const email: unknown = raw["email"];
  const maybePlan = Schema.decodeUnknownOption(NullableStringSchema)(raw["plan"]);
  if (typeof id !== "string" || typeof email !== "string" || Option.isNone(maybePlan)) return Option.none();
  return Option.some(
    encodeIdentity({
      id: id.slice(0, 120),
      email: email.slice(0, 120),
      plan: Option.map(maybePlan.value, (plan) => plan.slice(0, 40)),
    }),
  );
}

function limitsFrom(raw: unknown): Option.Option<AccountLimits> {
  if (!Predicate.isObject(raw)) return Option.none();
  const state: unknown = raw["state"];
  if (state === "none" || state === "unknown") return Option.some({ state, reason: text(raw["reason"], 200) });
  const asOf: unknown = raw["asOf"];
  const source: unknown = raw["source"];
  const rawWindows: unknown = raw["windows"];
  if (state !== "reading" || !isFiniteNumber(asOf) || (source !== "account" && source !== "saved") || !Array.isArray(rawWindows)) {
    return Option.none();
  }
  const windows: UsageWindow[] = [];
  for (const rawWindow of rawWindows.slice(0, MAX_WINDOWS)) {
    const maybeWindow = windowFrom(rawWindow);
    if (Option.isNone(maybeWindow)) return Option.none();
    windows.push(maybeWindow.value);
  }
  const spentResult = spentFrom(raw["spent"]);
  if (spentResult.kind === "invalid") return Option.none();
  const cliFailure: unknown = raw["cliFailure"];
  return Option.some({
    state,
    asOf,
    source,
    windows,
    ...(typeof cliFailure === "string" ? { cliFailure: cliFailure.slice(0, 200) } : {}),
    ...(spentResult.kind === "present" ? { spent: spentResult.value } : {}),
  });
}

/** Checked again when read back from the database, so rows a daemon before 0.7.0 sent, with counts instead of sessions, are dropped. */
export function localFrom(raw: unknown): Option.Option<LocalUse> {
  if (!Predicate.isObject(raw)) return Option.none();
  const state: unknown = raw["state"];
  if (state === "none") return Option.some({ state });
  if (state === "unknown") return Option.some({ state, reason: text(raw["reason"], 200) });
  const maybeSessions = sessionsFrom(raw["sessions"]);
  const periodDays: unknown = raw["periodDays"];
  if (Option.isNone(maybeSessions) || !isFiniteNumber(periodDays)) return Option.none();
  if (state === "tokens") return Option.some({ state, periodDays, sessions: maybeSessions.value });
  if (state !== "spend") return Option.none();
  const currency: unknown = raw["currency"];
  const exponent: unknown = raw["exponent"];
  const partial: unknown = raw["partial"];
  const maybeProvider = Schema.decodeUnknownOption(NullableProviderSchema)(raw["provider"]);
  if (
    typeof currency !== "string" ||
    typeof exponent !== "number" ||
    !Number.isInteger(exponent) ||
    exponent < 0 ||
    exponent > 6 ||
    typeof partial !== "boolean" ||
    Option.isNone(maybeProvider)
  ) {
    return Option.none();
  }
  return Option.some({
    state,
    periodDays,
    currency: currency.slice(0, 8),
    exponent,
    sessions: maybeSessions.value,
    partial,
    ...encodeProvider({ provider: maybeProvider.value }),
  });
}

function sessionsFrom(raw: unknown): Option.Option<SessionUse[]> {
  if (!Array.isArray(raw) || raw.length > MAX_SESSIONS) return Option.none();
  const sessions: SessionUse[] = [];
  for (const entry of raw) {
    if (!Predicate.isObject(entry)) return Option.none();
    const id: unknown = entry["id"];
    const amount: unknown = entry["amount"];
    const lastActiveAt: unknown = entry["lastActiveAt"];
    if (typeof id !== "string" || id === "" || !isFiniteNumber(amount) || !isFiniteNumber(lastActiveAt)) return Option.none();
    sessions.push({ id: id.slice(0, 100), amount, lastActiveAt });
  }
  return Option.some(sessions);
}

function windowFrom(raw: unknown): Option.Option<UsageWindow> {
  if (!Predicate.isObject(raw)) return Option.none();
  const name: unknown = raw["name"];
  const usedPercent: unknown = raw["usedPercent"];
  const maybeMinutes = Schema.decodeUnknownOption(NullableFiniteSchema)(raw["minutes"]);
  const maybeResetsAt = Schema.decodeUnknownOption(NullableFiniteSchema)(raw["resetsAt"]);
  if (typeof name !== "string" || !isFiniteNumber(usedPercent) || Option.isNone(maybeMinutes) || Option.isNone(maybeResetsAt)) {
    return Option.none();
  }
  return Option.some(encodeWindow({ name: name.slice(0, 40), minutes: maybeMinutes.value, usedPercent, resetsAt: maybeResetsAt.value }));
}

type Spent = NonNullable<Extract<AccountLimits, { state: "reading" }>["spent"]>;
type SpentResult = { readonly kind: "absent" } | { readonly kind: "invalid" } | { readonly kind: "present"; readonly value: Spent };

function spentFrom(raw: unknown): SpentResult {
  const maybeRaw = Option.fromUndefinedOr(raw);
  if (Option.isNone(maybeRaw)) return { kind: "absent" };
  if (!Predicate.isObject(maybeRaw.value)) return { kind: "invalid" };
  const maybeUsed = moneyFrom(maybeRaw.value["used"]);
  if (Option.isNone(maybeUsed)) return { kind: "invalid" };
  const maybeRawLimit = Option.fromNullOr(maybeRaw.value["limit"]);
  if (Option.isNone(maybeRawLimit)) {
    return { kind: "present", value: encodeSpent({ used: maybeUsed.value, limit: Option.none() }) };
  }
  const maybeLimit = moneyFrom(maybeRawLimit.value);
  if (Option.isNone(maybeLimit)) return { kind: "invalid" };
  return { kind: "present", value: encodeSpent({ used: maybeUsed.value, limit: Option.some(maybeLimit.value) }) };
}

function moneyFrom(raw: unknown): Option.Option<Money> {
  if (!Predicate.isObject(raw)) return Option.none();
  const amountMinor: unknown = raw["amountMinor"];
  const currency: unknown = raw["currency"];
  const exponent: unknown = raw["exponent"];
  if (
    !isFiniteNumber(amountMinor) ||
    typeof currency !== "string" ||
    typeof exponent !== "number" ||
    !Number.isInteger(exponent) ||
    exponent < 0 ||
    exponent > 6
  ) {
    return Option.none();
  }
  return Option.some({ amountMinor, currency: currency.slice(0, 8), exponent });
}

const text = (value: unknown, max: number): string => (typeof value === "string" ? value.slice(0, max) : "");
const isFiniteNumber = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

/** Which machine reported a session first, keyed by `sessionKey`: decides where a session found on two machines with the same last activity counts. */
export type FirstReports = ReadonlyMap<string, string>;
export const sessionKey = (input: { readonly tool: AccountUsage["tool"]; readonly id: string }): string => `${input.tool}:${input.id}`;

/**
 * Every account across every machine, one entry each: an account its tool names is one entry however many
 * machines use it, keyed by its email (else the id its tool gives); one its tool cannot name is one entry
 * per folder per machine. Its limits are the freshest reading any machine sent. Its local use counts each
 * session once, on the machine it belongs to (`countSessionsOnce`), and adds the machines up.
 */
export function groupAccounts(readings: ReadonlyArray<MachineAccountReading>, firstReports: FirstReports): AccountView[] {
  const groups = new Map<string, { key: AccountKey; readings: MachineAccountReading[] }>();
  for (const reading of readings) {
    const key = accountKey(reading);
    const id = JSON.stringify([reading.usage.tool, key]);
    const group = Option.getOrElse(Option.fromUndefinedOr(groups.get(id)), (): { key: AccountKey; readings: MachineAccountReading[] } => ({
      key,
      readings: [],
    }));
    group.readings.push(reading);
    groups.set(id, group);
  }
  return [...groups.values()]
    .map(({ key, readings: group }): AccountView => {
      const machines = countSessionsOnce(group, firstReports).sort((a, b) => a.machineKey.localeCompare(b.machineKey));
      const freshest = group.reduce(fresher);
      const maybeIdentity = Option.flatMap(
        Option.fromUndefinedOr(group.find((reading) => Option.isSome(Option.fromNullOr(reading.usage.identity)))),
        (reading) => Option.fromNullOr(reading.usage.identity),
      );
      return {
        tool: freshest.usage.tool,
        key,
        ...NullableIdentityField({ identity: maybeIdentity }),
        limits: freshest.usage.limits,
        localTotal: addLocalUse(machines.map((machine) => machine.usage.local)),
        machines,
      };
    })
    .sort((a, b) => a.tool.localeCompare(b.tool) || keyText(a.key).localeCompare(keyText(b.key)));
}

function accountKey({ machineKey, usage }: MachineAccountReading): AccountKey {
  const maybeIdentity = Option.fromNullOr(usage.identity);
  if (Option.isSome(maybeIdentity) && maybeIdentity.value.email !== "") return { kind: "email", email: maybeIdentity.value.email };
  if (Option.isSome(maybeIdentity) && maybeIdentity.value.id !== "") return { kind: "id", id: maybeIdentity.value.id };
  return { kind: "unidentified", machineKey, home: usage.home };
}

const keyText = (key: AccountKey): string => (key.kind === "email" ? key.email : key.kind === "id" ? key.id : `${key.home} ${key.machineKey}`);

/** Whose limits to show: a reading beats none, the later reading wins, and without readings the latest report. */
function fresher(a: MachineAccountReading, b: MachineAccountReading): MachineAccountReading {
  const [x, y] = [a.usage.limits, b.usage.limits];
  if (x.state === "reading" && y.state === "reading") return y.asOf > x.asOf ? b : a;
  if (x.state === "reading") return a;
  if (y.state === "reading") return b;
  return b.reportedAt > a.reportedAt ? b : a;
}

/**
 * Each machine's reading of one account, its local use reduced to the sessions that count on it. A session
 * on several machines (session files copied or synced between them) counts once: on the machine where it
 * was last active, and when they agree, as for copied files, on the machine that reported it first, which
 * is where it ran. Its amount there covers the whole session, since each tool's figure for a session is
 * cumulative.
 */
function countSessionsOnce(group: ReadonlyArray<MachineAccountReading>, firstReports: FirstReports): MachineAccountView[] {
  const owners = new Map<string, { readonly machineKey: string; readonly lastActiveAt: number }>();
  for (const { machineKey, usage } of group) {
    if (usage.local.state !== "spend" && usage.local.state !== "tokens") continue;
    for (const session of usage.local.sessions) {
      const key = sessionKey({ tool: usage.tool, id: session.id });
      const maybeHeld = Option.fromUndefinedOr(owners.get(key));
      const wins =
        Option.isNone(maybeHeld) ||
        session.lastActiveAt > maybeHeld.value.lastActiveAt ||
        (session.lastActiveAt === maybeHeld.value.lastActiveAt && Option.contains(Option.fromUndefinedOr(firstReports.get(key)), machineKey));
      if (wins) owners.set(key, { machineKey, lastActiveAt: session.lastActiveAt });
    }
  }
  return group.map(({ machineKey, reportedAt, usage }) => {
    const { local } = usage;
    if (local.state !== "spend" && local.state !== "tokens") return { machineKey, reportedAt, usage: { ...usage, local } };
    const counted = local.sessions.filter((session) =>
      Option.exists(Option.fromUndefinedOr(owners.get(sessionKey({ tool: usage.tool, id: session.id }))), (owner) => owner.machineKey === machineKey),
    );
    const amount = counted.reduce((sum, session) => sum + session.amount, 0);
    const total: LocalUseTotal =
      local.state === "tokens"
        ? { state: "tokens", periodDays: local.periodDays, count: amount, sessions: counted.length }
        : counted.length === 0
          ? { state: "none" }
          : {
              state: "spend",
              asOf: Math.max(...counted.map((session) => session.lastActiveAt)),
              periodDays: local.periodDays,
              spent: { amountMinor: amount, currency: local.currency, exponent: local.exponent },
              sessions: counted.length,
              partial: local.partial,
              ...encodeProvider({ provider: Option.fromNullOr(local.provider) }),
            };
    return { machineKey, reportedAt, usage: { ...usage, local: total } };
  });
}

/** Machines' local use added up. One that could not be read makes the total a lower bound. */
export function addLocalUse(uses: ReadonlyArray<LocalUseTotal>): LocalUseTotal {
  const read = uses.filter((use) => use.state === "spend" || use.state === "tokens");
  const maybeUnreadable = Option.fromUndefinedOr(uses.find((use) => use.state === "unknown"));
  if (read.length === 0) return Option.getOrElse(maybeUnreadable, (): LocalUseTotal => ({ state: "none" }));
  const spends = read.filter((use) => use.state === "spend");
  const tokens = read.filter((use) => use.state === "tokens");
  const maybeFirstSpend = Option.fromUndefinedOr(spends[0]);
  if (Option.isNone(maybeFirstSpend)) {
    const maybeFirstTokens = Option.fromUndefinedOr(tokens[0]);
    if (Option.isNone(maybeFirstTokens)) return { state: "none" };
    return {
      state: "tokens",
      periodDays: maybeFirstTokens.value.periodDays,
      count: tokens.reduce((sum, use) => sum + use.count, 0),
      sessions: tokens.reduce((sum, use) => sum + use.sessions, 0),
      ...(Option.isSome(maybeUnreadable) ? { partial: true } : {}),
    };
  }
  // One tool reports one kind and one currency; a mismatch is not added, so the total says "at least".
  const first = maybeFirstSpend.value;
  const same = spends.filter((use) => use.spent.currency === first.spent.currency && use.spent.exponent === first.spent.exponent);
  const maybeBedrock: Option.Option<"bedrock"> = same.some((use) => Option.contains(Option.fromNullOr(use.provider), "bedrock"))
    ? Option.some("bedrock")
    : Option.none();
  return {
    state: "spend",
    asOf: Math.max(...same.map((use) => use.asOf)),
    periodDays: first.periodDays,
    spent: { ...first.spent, amountMinor: same.reduce((sum, use) => sum + use.spent.amountMinor, 0) },
    sessions: same.reduce((sum, use) => sum + use.sessions, 0),
    partial: same.some((use) => use.partial) || Option.isSome(maybeUnreadable) || same.length !== spends.length || tokens.length > 0,
    ...encodeProvider({ provider: maybeBedrock }),
  };
}

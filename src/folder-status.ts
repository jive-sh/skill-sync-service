import { Option, Schema } from "effect";
import { Query } from "effect-qb";
import { folders } from "./database";

const FolderStateSchema = Schema.Literals(["idle", "attention"]);
const RecoverySchema = Schema.Literals(["automatic", "manual", "unknown"]);
const FolderStatusMessageSchema = Schema.Struct({
  type: Schema.Literal("status"),
  folder: Schema.String,
  state: FolderStateSchema,
  recovery: Schema.OptionFromOptionalKey(RecoverySchema),
  detail: Schema.OptionFromOptionalKey(Schema.OptionFromNullOr(Schema.String)),
  activity: Schema.OptionFromOptionalKey(Schema.OptionFromNullOr(Schema.String)),
});

const StoredStatusSchema = Schema.Struct({
  recovery: Schema.OptionFromNullOr(RecoverySchema),
  detail: Schema.OptionFromNullOr(Schema.String),
});
const encodeStoredStatus = Schema.encodeSync(StoredStatusSchema);

/** The connection owns the machine key. Each report replaces recovery and detail together, even after a daemon downgrade. */
export function folderStatusUpdate(input: { readonly machineKey: string; readonly message: unknown; readonly now: number }) {
  const maybeStatus = Schema.decodeUnknownOption(FolderStatusMessageSchema)(input.message);
  if (Option.isNone(maybeStatus)) return Option.none();
  const status = maybeStatus.value;
  if (status.state === "idle" && Option.isSome(status.recovery)) return Option.none();
  const folder = Query.and(Query.eq(folders.machine_key, input.machineKey), Query.eq(folders.path, status.folder));
  const fields = { state: status.state, ...encodeStoredStatus({ recovery: status.recovery, detail: Option.flatten(status.detail) }) };
  // Reconnects have no activity and must preserve the time of the last change.
  return Option.some(
    Option.match(Option.flatten(status.activity), {
      onNone: () => Query.update(folders, fields).pipe(Query.where(folder)),
      onSome: (activity) => Query.update(folders, { ...fields, last_activity_at: input.now, last_activity: activity }).pipe(Query.where(folder)),
    }),
  );
}

export const folderSnapshotQuery = Query.select({
  machine_key: folders.machine_key,
  path: folders.path,
  enabled: folders.enabled,
  state: folders.state,
  recovery: folders.recovery,
  detail: folders.detail,
  last_activity_at: folders.last_activity_at,
  last_activity: folders.last_activity,
}).pipe(Query.from(folders), Query.orderBy(folders.machine_key), Query.orderBy(folders.path));

const FolderRowSchema = Schema.Struct({
  machine_key: Schema.String,
  path: Schema.String,
  enabled: Schema.Number,
  state: FolderStateSchema,
  ...StoredStatusSchema.fields,
  last_activity_at: Schema.OptionFromNullOr(Schema.Number),
  last_activity: Schema.OptionFromNullOr(Schema.String),
});
export const decodeFolderRows = Schema.decodeUnknownOption(Schema.Array(FolderRowSchema));

const FolderViewFields = Schema.Struct({
  recovery: Schema.OptionFromOptionalKey(RecoverySchema),
  detail: Schema.OptionFromNullOr(Schema.String),
  lastActivityAt: Schema.OptionFromNullOr(Schema.Number),
  lastActivity: Schema.OptionFromNullOr(Schema.String),
});
const encodeFolderView = Schema.encodeSync(FolderViewFields);

export const folderView = (row: typeof FolderRowSchema.Type) => ({
  path: row.path,
  enabled: row.enabled === 1,
  state: row.state,
  ...encodeFolderView({ recovery: row.recovery, detail: row.detail, lastActivityAt: row.last_activity_at, lastActivity: row.last_activity }),
});

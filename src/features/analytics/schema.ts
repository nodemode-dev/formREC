/**
 * The analytics model: one stable, versioned schema of facts and dimensions that every export (CSV and NDJSON files,
 * PostgreSQL, BigQuery, Snowflake, the webhook stream) writes, so a query written once works against all of them.
 *
 * Facts are things that happened: a view (one visit to a share page), a CTA click, a download, a comment, a reaction,
 * an activity-log entry. Each fact row has a primary key and `updated_at`, which is how exports are incremental (a
 * cursor per table, cursor.ts). A row can change after it was exported (a view gains plays, a comment is resolved):
 * it is exported again with a later `updated_at`, and a warehouse load upserts on the primary key, so the latest row
 * per key is always the truth. Dimensions describe the things facts point at (recordings, people, spaces, tags,
 * shares) and are small, so each export writes them whole (a snapshot that replaces the last).
 *
 * The schema is documented in docs/analytics.md and served by GET /api/analytics/schema and formrec_analytics_export;
 * SCHEMA_VERSION changes only when a column is removed or changes meaning (adding a column is not a new version).
 */
export const SCHEMA_VERSION = 1

export type ColumnType = 'text' | 'integer' | 'float' | 'boolean' | 'timestamp'
export type Value = string | number | boolean | null
export type Row = Record<string, Value>

export interface Column {
  name: string
  type: ColumnType
  description: string
  nullable: boolean
}

export interface TableSpec {
  name: string
  kind: 'fact' | 'dimension'
  /** The primary key: one row per key value (the latest, for facts). */
  key: string[]
  description: string
  columns: Column[]
}

const col = (name: string, type: ColumnType, description: string, nullable = false): Column => ({ name, type, description, nullable })

const UPDATED = col('updated_at', 'timestamp', 'When this row last changed; the incremental cursor.')

export const TABLES: readonly TableSpec[] = [
  {
    name: 'fact_views', kind: 'fact', key: ['recording_id', 'view_id'],
    description: 'One row per viewing session: a visit to a share page (source share) or a play in this app (source local).',
    columns: [
      col('recording_id', 'text', 'The recording (dim_recordings).'),
      col('view_id', 'text', 'The visit: a random id the share page makes for each page load.'),
      col('share_id', 'text', 'The share link used (dim_shares); empty for local plays and older lines.', true),
      col('source', 'text', 'share or local.'),
      col('viewer_id', 'text', 'The viewer (dim_people); the same person has the same id on every view.'),
      col('viewer_name', 'text', 'The name the viewer gave, or their email.', true),
      col('viewer_email', 'text', 'The email the viewer identified with, when they did.', true),
      col('is_owner', 'boolean', 'True for the owner\'s own plays in this app.'),
      col('started_at', 'timestamp', 'The first event of the visit.'),
      col('percent', 'float', 'How far through the recording the viewer got, 0 to 100 (100 when it was watched to the end).'),
      col('watched_ms', 'integer', 'Watch time on the recording\'s own clock: the whole length when finished, else the furthest point reached.'),
      col('duration_ms', 'integer', 'The recording\'s length.'),
      col('plays', 'integer', 'Play presses.'),
      col('seeks', 'integer', 'Seeks.'),
      col('speed', 'float', 'The last playback speed the viewer chose, else the share\'s default speed.'),
      col('quality', 'integer', 'The video height the viewer was served (360, 720, ...), when the share page reported it.', true),
      col('cta_clicks', 'integer', 'Call-to-action clicks in this view.'),
      col('downloads', 'integer', 'Downloads in this view.'),
      col('completed', 'boolean', 'Reached 95 percent or the end.'),
      col('qualified', 'boolean', 'Counts as a view in Insights: watched 5 seconds or 75 percent, or finished, or clicked a CTA.'),
      UPDATED,
    ],
  },
  {
    name: 'fact_cta_clicks', kind: 'fact', key: ['event_id'],
    description: 'One row per call-to-action click on a share page.',
    columns: [
      col('event_id', 'text', 'A stable id for the event.'), col('recording_id', 'text', 'The recording.'), col('view_id', 'text', 'The view (fact_views).'),
      col('share_id', 'text', 'The share link.', true), col('viewer_id', 'text', 'The viewer.'), col('label', 'text', 'The button\'s label.', true),
      col('at_ms', 'integer', 'Where on the recording the click happened.'), col('clicked_at', 'timestamp', 'When.'), UPDATED,
    ],
  },
  {
    name: 'fact_downloads', kind: 'fact', key: ['event_id'],
    description: 'One row per download from a share page.',
    columns: [
      col('event_id', 'text', 'A stable id for the event.'), col('recording_id', 'text', 'The recording.'), col('view_id', 'text', 'The view (fact_views).'),
      col('share_id', 'text', 'The share link.', true), col('viewer_id', 'text', 'The viewer.'), col('downloaded_at', 'timestamp', 'When.'), UPDATED,
    ],
  },
  {
    name: 'fact_comments', kind: 'fact', key: ['comment_id'],
    description: 'One row per comment or threaded reply on a recording.',
    columns: [
      col('comment_id', 'text', 'The comment.'), col('recording_id', 'text', 'The recording.'), col('parent_id', 'text', 'The comment this answers.', true),
      col('author_id', 'text', 'The author (dim_people).'), col('author_name', 'text', 'The author\'s name.'), col('body', 'text', 'The text.'),
      col('at_ms', 'integer', 'The moment it is pinned to; empty for a comment on the whole recording.', true), col('has_recorded_reply', 'boolean', 'A camera or screen reply is attached.'),
      col('mentions', 'integer', 'People @-mentioned.'), col('resolved', 'boolean', 'The thread is resolved.'), col('resolved_at', 'timestamp', 'When it was resolved.', true),
      col('created_at', 'timestamp', 'When it was written.'), col('edited_at', 'timestamp', 'When it was last edited.', true), UPDATED,
    ],
  },
  {
    name: 'fact_reactions', kind: 'fact', key: ['reaction_id'],
    description: 'One row per reaction pinned to a moment of a recording.',
    columns: [
      col('reaction_id', 'text', 'The reaction.'), col('recording_id', 'text', 'The recording.'), col('kind', 'text', 'The reaction kind.'),
      col('at_ms', 'integer', 'The moment.'), col('author_id', 'text', 'The author (dim_people).'), col('author_name', 'text', 'The author\'s name.'),
      col('created_at', 'timestamp', 'When.'), UPDATED,
    ],
  },
  {
    name: 'fact_activity', kind: 'fact', key: ['event_id'],
    description: 'The workspace activity log: what was done in this library, by whom.',
    columns: [
      col('event_id', 'text', 'A stable id for the entry.'), col('at', 'timestamp', 'When.'), col('action', 'text', 'What was done (saved, shared, trashed, ...).'),
      col('actor', 'text', 'owner, agent, system, or a person\'s email.'), col('recording_id', 'text', 'What it was done to, when that is a recording.', true),
      col('target', 'text', 'The recording, profile, person or setting.', true), col('detail', 'text', 'More about it.', true), UPDATED,
    ],
  },
  {
    name: 'dim_recordings', kind: 'dimension', key: ['recording_id'],
    description: 'Every recording in the library.',
    columns: [
      col('recording_id', 'text', 'The id.'), col('title', 'text', 'The title.'), col('created_at', 'timestamp', 'When it was made.'),
      col('duration_ms', 'integer', 'Length.'), col('source', 'text', 'person or agent.'), col('mode', 'text', 'walkthrough or another recording mode.', true),
      col('folder_id', 'text', 'The library folder.', true), col('folder_name', 'text', 'The folder\'s name.', true), col('archived_at', 'timestamp', 'When it was archived.', true),
      col('tags', 'text', 'Its tags, separated by semicolons (dim_recording_tags has one row each).'), col('spaces', 'text', 'Its spaces, separated by semicolons.'),
      col('share_id', 'text', 'Its share link, when it is shared.', true),
    ],
  },
  {
    name: 'dim_people', kind: 'dimension', key: ['person_id'],
    description: 'The owner, the workspace\'s people and the viewers FormREC has seen.',
    columns: [
      col('person_id', 'text', 'The id facts use as viewer_id and author_id.'), col('name', 'text', 'The name.'), col('email', 'text', 'The email, when known.', true),
      col('kind', 'text', 'owner or viewer.'), col('groups', 'text', 'Workspace groups, separated by semicolons.'), col('first_seen', 'timestamp', 'First seen; empty for the owner.', true), col('last_seen', 'timestamp', 'Last seen; empty for the owner.', true),
    ],
  },
  {
    name: 'dim_spaces', kind: 'dimension', key: ['space_id'],
    description: 'The library\'s spaces.',
    columns: [
      col('space_id', 'text', 'The id.'), col('name', 'text', 'The name.'), col('visibility', 'text', 'open or closed.'), col('kind', 'text', 'local or synced.'),
      col('members', 'integer', 'Member count.'), col('archived', 'boolean', 'Archived.'), col('created_at', 'timestamp', 'Created.'),
    ],
  },
  {
    name: 'dim_tags', kind: 'dimension', key: ['tag'],
    description: 'Every tag in use.',
    columns: [col('tag', 'text', 'The tag.'), col('recordings', 'integer', 'Recordings carrying it.'), col('pinned', 'boolean', 'Pinned in the library.')],
  },
  {
    name: 'dim_recording_tags', kind: 'dimension', key: ['recording_id', 'tag'],
    description: 'Which recording carries which tag.',
    columns: [col('recording_id', 'text', 'The recording.'), col('tag', 'text', 'The tag.')],
  },
  {
    name: 'dim_recording_spaces', kind: 'dimension', key: ['recording_id', 'space_id'],
    description: 'Which recording is shared to which space.',
    columns: [col('recording_id', 'text', 'The recording.'), col('space_id', 'text', 'The space.')],
  },
  {
    name: 'dim_shares', kind: 'dimension', key: ['share_id'],
    description: 'Every share link.',
    columns: [
      col('share_id', 'text', 'The id in the link.'), col('recording_id', 'text', 'The recording.'), col('privacy', 'text', 'link, people, workspace, password or private.'),
      col('created_at', 'timestamp', 'Created.'), col('expires_at', 'timestamp', 'Expiry.', true), col('download', 'boolean', 'Downloads allowed.'),
      col('require_email', 'text', 'The email gate.'), col('listed', 'boolean', 'Listed on the front page.'), col('default_speed', 'float', 'The speed the page starts at.'),
    ],
  },
]

export const FACT_TABLES: readonly TableSpec[] = TABLES.filter((t) => t.kind === 'fact')
export const TABLE_NAMES: readonly string[] = TABLES.map((t) => t.name)

export function tableSpec(name: string): TableSpec {
  const spec = TABLES.find((t) => t.name === name)
  if (!spec) throw new Error(`no table ${name}; the tables are ${TABLE_NAMES.join(', ')}`)
  return spec
}

/** The documented schema as data (also the schema.json written beside file exports). */
export function schemaDoc(): { version: number; tables: TableSpec[] } {
  return { version: SCHEMA_VERSION, tables: TABLES.map((t) => ({ ...t, columns: t.columns.map((c) => ({ ...c })) })) }
}

const tagGroups = require('./tagGroupService');
// models/document.ts creates the tables.
const documentModel = require('../models/document');
const db = documentModel.getDatabase();

function enqueue(documentId: number, names: unknown) {
  const insert = db.prepare(`INSERT OR IGNORE INTO tag_exceptions
    (id, document_id, suggested_name, normalized_name) VALUES (?, ?, ?, ?)`);
  const transaction = db.transaction((values: string[]) => values.forEach((name: string) => insert.run(documentModel.newRecordId(), documentId, name, tagGroups.normalizeTag(name))));
  transaction(tagGroups.cleanTags(names));
}

function list(status = 'pending') {
  return db.prepare(`SELECT * FROM tag_exceptions WHERE status = ? ORDER BY datetime(created_at) DESC, id DESC`).all(status);
}

function get(id: number) { return db.prepare(`SELECT * FROM tag_exceptions WHERE id = ?`).get(id); }
function resolve(id: number, status: 'approved' | 'rejected', groupId: string | null = null) {
  return db.prepare(`UPDATE tag_exceptions SET status = ?, resolution_group = ?, resolved_at = CURRENT_TIMESTAMP WHERE id = ? AND status = 'pending'`).run(status, groupId, id);
}

/** Remembers which tags the AI set, each name with the id Paperless has for it. */
function recordAssignments(documentId: number, assigned: Array<{ name: string; id: number }>) {
  const insert = db.prepare(`INSERT INTO tag_ai_assignments (document_id, normalized_name, tag_id) VALUES (?, ?, ?)
    ON CONFLICT(document_id, normalized_name) DO UPDATE SET tag_id = excluded.tag_id`);
  db.transaction(() => assigned.forEach(({ name, id }) => insert.run(documentId, tagGroups.normalizeTag(name), id)))();
}

function assignmentCount(documentId: number) {
  return db.prepare(`SELECT COUNT(*) AS count FROM tag_ai_assignments WHERE document_id = ?`).get(documentId).count;
}

export = { enqueue, list, get, resolve, recordAssignments, assignmentCount };

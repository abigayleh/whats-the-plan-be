const express = require('express');
const prisma = require('../lib/prisma');
const { getMembership } = require('../lib/membership');
const { loadListAccess, loadEditableTask, isValidAssignee } = require('../lib/listAccess');
const { serializeAttachment, publicUser } = require('../lib/serializers');
const { isValidRule, snapToOccurrence } = require('../lib/recurrence');
const { remapOccurrenceDates, matchesOccurrence, toggleOccurrenceDate } = require('../lib/occurrenceDates');
const { isValidSubtasks } = require('../lib/subtasks');
const { emitToGroup, emitToUser } = require('../socket');

const router = express.Router();

const TASK_STATUSES = ['TODO', 'IN_PROGRESS', 'DONE'];
const DATE_FIELDS = ['dueDate', 'scheduledStart', 'scheduledEnd'];

const serializeList = (list) => ({
  id: list.id,
  name: list.name,
  ownerId: list.ownerId,
  groupId: list.groupId,
  isSystem: list.isSystem,
  isDefault: list.isDefault,
  icon: list.icon,
  color: list.color,
  showUnscheduledOnCalendar: list.showUnscheduledOnCalendar,
  createdAt: list.createdAt,
  taskCount: list._count?.tasks ?? 0,
  // Per-user arrangement position; null when this user hasn't placed the list yet.
  position: list.placements?.[0]?.position ?? null,
});

// Color is a palette key (e.g. "coral"), same convention as GroupMember.color — not a hex string.
const isValidColor = (value) => value == null || typeof value === 'string';

const serializeTask = (task) => ({
  id: task.id,
  listId: task.listId,
  title: task.title,
  description: task.description,
  status: task.status,
  dueDate: task.dueDate,
  scheduledStart: task.scheduledStart,
  scheduledEnd: task.scheduledEnd,
  recurrenceRule: task.recurrenceRule,
  completedDates: task.completedDates || [],
  skippedDates: task.skippedDates || [],
  subtasks: task.subtasks || [],
  assignedToId: task.assignedToId,
  assignee: task.assignee ? publicUser(task.assignee) : null,
  createdById: task.createdById,
  createdAt: task.createdAt,
  attachments: (task.attachments || []).map(serializeAttachment),
  location: task.location ?? null,
  // Surfaced when the task's list is included; null everywhere else (non-itinerary tasks).
  itineraryId: task.list?.itineraryId ?? null,
  // The caller's own order, only when the query loaded their placement (see placementFor).
  ...(task.placements && { position: task.placements[0]?.position ?? null }),
});

// Include clause that loads just the caller's TaskPlacement, for serializeTask's `position`.
const placementFor = (userId) => ({ where: { userId }, select: { position: true } });

const taskInclude = { attachments: true, assignee: true };

// A place pinned on the itinerary map: null, or { label, lat, lng } with numeric coordinates.
const isValidLocation = (value) => value == null
  || (typeof value === 'object'
    && typeof value.label === 'string'
    && typeof value.lat === 'number'
    && typeof value.lng === 'number');

// Validates the fields present in body. `partial` skips required checks (PATCH).
function buildTaskData(body, { partial }) {
  const data = {};
  if (body.title !== undefined || !partial) {
    const title = String(body.title || '').trim();
    if (!title) return { error: 'Title required' };
    data.title = title;
  }
  if (body.description !== undefined) data.description = body.description || null;
  if (body.status !== undefined) {
    if (!TASK_STATUSES.includes(body.status)) return { error: 'Invalid status' };
    data.status = body.status;
    // Stamped here rather than inferred later: the sweep needs to know *when* it was done,
    // and un-doing clears it so a revived to-do can't be swept on its old completion.
    data.completedAt = body.status === 'DONE' ? new Date() : null;
  }
  for (const field of DATE_FIELDS) {
    if (body[field] === undefined) continue;
    if (body[field] == null) {
      data[field] = null;
      continue;
    }
    const date = new Date(body[field]);
    if (isNaN(date.getTime())) return { error: `Invalid ${field}` };
    data[field] = date;
  }
  if (body.recurrenceRule !== undefined) {
    if (body.recurrenceRule == null) data.recurrenceRule = null;
    else if (!isValidRule(body.recurrenceRule)) return { error: 'Invalid recurrenceRule' };
    else data.recurrenceRule = body.recurrenceRule;
  }
  if (body.subtasks !== undefined) {
    if (body.subtasks == null) data.subtasks = [];
    else if (!isValidSubtasks(body.subtasks)) return { error: 'Invalid subtasks' };
    else data.subtasks = body.subtasks;
  }
  if (body.location !== undefined) {
    if (!isValidLocation(body.location)) return { error: 'Invalid location' };
    data.location = body.location || null;
  }
  return { data };
}

// A task is either date-only (dueDate) or timed (scheduledStart+End), never half-timed.
function validateSchedule(task) {
  if ((task.scheduledStart == null) !== (task.scheduledEnd == null))
    return 'scheduledStart and scheduledEnd must be set together';
  if (task.scheduledStart && task.scheduledEnd < task.scheduledStart)
    return 'scheduledEnd must be after scheduledStart';
  if (task.recurrenceRule && !task.dueDate && !task.scheduledStart)
    return 'A recurring task needs a dueDate or a scheduled time';
  return null;
}

// Routes a list/task event to the group room, or the owner's room if private.
const emitScoped = (list, type, payload) =>
  list.groupId ? emitToGroup(list.groupId, type, payload) : emitToUser(list.ownerId, type, payload);

// Only one list can be the default per space (a group, or an owner's private lists).
// Clears the flag on every other list in the same space so setting a new default is exclusive.
const clearOtherDefaults = (tx, list) =>
  tx.list.updateMany({
    where: {
      id: { not: list.id },
      isDefault: true,
      ...(list.groupId ? { groupId: list.groupId } : { groupId: null, ownerId: list.ownerId }),
    },
    data: { isDefault: false },
  });

// --- Lists ---

router.get('/', async (req, res) => {
  const { groupId } = req.query;
  const memberGroupIds = (
    await prisma.groupMember.findMany({ where: { userId: req.userId }, select: { groupId: true } })
  ).map((m) => m.groupId);

  let where;
  if (groupId === 'personal') {
    where = { groupId: null, ownerId: req.userId };
  } else if (groupId !== undefined) {
    if (!memberGroupIds.includes(groupId)) return res.status(403).json({ error: 'Not a member of this group' });
    where = { groupId };
  } else {
    where = { OR: [{ groupId: null, ownerId: req.userId }, { groupId: { in: memberGroupIds } }] };
  }
  // Itinerary-owned lists are managed inside the itinerary, never in the normal Lists view.
  where.itineraryId = null;

  const lists = await prisma.list.findMany({
    where,
    include: { _count: { select: { tasks: true } }, placements: { where: { userId: req.userId } } },
  });
  res.json(lists.map(serializeList));
});

// Persist this user's list order. Body: { lists: [{ listId, position }] }. Personal
// overlay — only affects the caller, so we emit to their room alone. Last write wins.
router.put('/arrangement', async (req, res) => {
  const items = req.body?.lists;
  if (!Array.isArray(items)) return res.status(400).json({ error: 'lists array required' });
  for (const it of items) {
    if (typeof it?.listId !== 'string' || !Number.isInteger(it?.position))
      return res.status(400).json({ error: 'Each item needs listId and integer position' });
  }

  const memberGroupIds = (
    await prisma.groupMember.findMany({ where: { userId: req.userId }, select: { groupId: true } })
  ).map((m) => m.groupId);
  const visible = await prisma.list.findMany({
    where: {
      id: { in: items.map((i) => i.listId) },
      OR: [{ groupId: null, ownerId: req.userId }, { groupId: { in: memberGroupIds } }],
    },
    select: { id: true },
  });
  const visibleIds = new Set(visible.map((l) => l.id));
  const valid = items.filter((i) => visibleIds.has(i.listId));

  await prisma.$transaction(valid.map((i) =>
    prisma.listPlacement.upsert({
      where: { userId_listId: { userId: req.userId, listId: i.listId } },
      create: { userId: req.userId, listId: i.listId, position: i.position },
      update: { position: i.position },
    })));

  emitToUser(req.userId, 'lists:arranged', { lists: valid.map((i) => ({ id: i.listId, position: i.position })) });
  res.json({ ok: true });
});

router.post('/', async (req, res) => {
  const name = String(req.body?.name || '').trim();
  if (!name) return res.status(400).json({ error: 'List name required' });
  const groupId = req.body?.groupId || null;
  if (groupId && !(await getMembership(req.userId, groupId)))
    return res.status(403).json({ error: 'Not a member of this group' });
  if (!isValidColor(req.body?.color)) return res.status(400).json({ error: 'Invalid color' });
  const showUnscheduledOnCalendar = req.body?.showUnscheduledOnCalendar;
  if (showUnscheduledOnCalendar !== undefined && typeof showUnscheduledOnCalendar !== 'boolean')
    return res.status(400).json({ error: 'Invalid showUnscheduledOnCalendar' });
  const isDefault = req.body?.isDefault === true;
  if (req.body?.isDefault !== undefined && typeof req.body.isDefault !== 'boolean')
    return res.status(400).json({ error: 'Invalid isDefault' });

  const data = {
    name,
    ownerId: req.userId,
    groupId,
    isDefault,
    icon: req.body?.icon || null,
    color: req.body?.color || null,
    ...(showUnscheduledOnCalendar !== undefined && { showUnscheduledOnCalendar }),
  };
  // A new default demotes the old one in the same space — do both writes atomically.
  const list = isDefault
    ? await prisma.$transaction(async (tx) => {
      const created = await tx.list.create({ data });
      await clearOtherDefaults(tx, created);
      return created;
    })
    : await prisma.list.create({ data });
  const payload = serializeList(list);
  emitScoped(list, 'list:created', payload);
  res.status(201).json(payload);
});

router.patch('/:id', async (req, res) => {
  const access = await loadListAccess(req.params.id, req.userId);
  if (access.error) return res.status(access.status).json({ error: access.error });
  if (!access.canManageList) return res.status(403).json({ error: 'Not allowed to modify this list' });
  if ('groupId' in req.body && (req.body.groupId || null) !== access.list.groupId)
    return res.status(400).json({ error: 'List scope is immutable' });
  const name = String(req.body?.name || '').trim();
  if (!name) return res.status(400).json({ error: 'List name required' });
  const data = { name };
  if (req.body.icon !== undefined) data.icon = req.body.icon || null;
  if (req.body.color !== undefined) {
    if (!isValidColor(req.body.color)) return res.status(400).json({ error: 'Invalid color' });
    data.color = req.body.color || null;
  }
  if (req.body.showUnscheduledOnCalendar !== undefined) {
    if (typeof req.body.showUnscheduledOnCalendar !== 'boolean')
      return res.status(400).json({ error: 'Invalid showUnscheduledOnCalendar' });
    data.showUnscheduledOnCalendar = req.body.showUnscheduledOnCalendar;
  }
  if (req.body.isDefault !== undefined) {
    if (typeof req.body.isDefault !== 'boolean')
      return res.status(400).json({ error: 'Invalid isDefault' });
    data.isDefault = req.body.isDefault;
  }

  // Promoting this list to default demotes the old one in the same space — one atomic write.
  const list = data.isDefault === true
    ? await prisma.$transaction(async (tx) => {
      const updated = await tx.list.update({ where: { id: req.params.id }, data });
      await clearOtherDefaults(tx, updated);
      return updated;
    })
    : await prisma.list.update({ where: { id: req.params.id }, data });
  const payload = serializeList(list);
  emitScoped(list, 'list:updated', payload);
  res.json(payload);
});

router.delete('/:id', async (req, res) => {
  const access = await loadListAccess(req.params.id, req.userId);
  if (access.error) return res.status(access.status).json({ error: access.error });
  if (!access.canManageList) return res.status(403).json({ error: 'Not allowed to modify this list' });

  await prisma.list.delete({ where: { id: req.params.id } });
  emitScoped(access.list, 'list:deleted', { id: req.params.id });
  res.status(204).end();
});

// --- Tasks (nested under a list) ---

router.get('/:listId/tasks', async (req, res) => {
  const access = await loadListAccess(req.params.listId, req.userId);
  if (access.error) return res.status(access.status).json({ error: access.error });
  const tasks = await prisma.task.findMany({
    where: { listId: req.params.listId },
    include: { ...taskInclude, placements: placementFor(req.userId) },
    orderBy: { createdAt: 'asc' },
  });
  res.json(tasks.map(serializeTask));
});

router.post('/:listId/tasks', async (req, res) => {
  const access = await loadListAccess(req.params.listId, req.userId);
  if (access.error) return res.status(access.status).json({ error: access.error });

  const built = buildTaskData(req.body || {}, { partial: false });
  if (built.error) return res.status(400).json({ error: built.error });
  const { data } = built;

  const scheduleError = validateSchedule({
    dueDate: data.dueDate ?? null,
    scheduledStart: data.scheduledStart ?? null,
    scheduledEnd: data.scheduledEnd ?? null,
    recurrenceRule: data.recurrenceRule ?? null,
  });
  if (scheduleError) return res.status(400).json({ error: scheduleError });

  const assignedToId = req.body?.assignedToId || null;
  if (!(await isValidAssignee(assignedToId, access.list)))
    return res.status(400).json({ error: 'Invalid assignee' });

  const task = await prisma.task.create({
    data: { ...data, listId: req.params.listId, assignedToId, createdById: req.userId },
    include: taskInclude,
  });
  const payload = serializeTask(task);
  emitScoped(access.list, 'task:created', payload);
  res.status(201).json(payload);
});

router.patch('/:listId/tasks/:id', async (req, res) => {
  const result = await loadEditableTask(req.params.id, req.params.listId, req.userId);
  if (result.error) return res.status(result.status).json({ error: result.error });

  const body = req.body || {};

  // Per-day completion for a recurring series: toggle one occurrence's date in completedDates,
  // leaving the series (and its scalar status) untouched so it keeps recurring.
  if (body.occurrenceDate !== undefined) {
    const sent = new Date(body.occurrenceDate);
    if (isNaN(sent.getTime())) return res.status(400).json({ error: 'Invalid occurrenceDate' });
    // The client may only know which day it means (ticking a missed occurrence from Overdue),
    // and can't reproduce the expansion's exact time-of-day across timezones — so snap.
    const occurrence = snapToOccurrence(result.task, sent, req.timeZone);
    const next = toggleOccurrenceDate(result.task, result.task.completedDates, occurrence, req.timeZone);
    const task = await prisma.task.update({
      where: { id: req.params.id }, data: { completedDates: next }, include: taskInclude,
    });
    const payload = serializeTask(task);
    emitScoped(result.list, 'task:updated', payload);
    return res.json(payload);
  }

  // Removing one day from a series: record the occurrence in skippedDates so it stops
  // expanding, leaving every other day — and the series itself — alone. Deleting the whole
  // to-do stays a DELETE, which the calendar deliberately doesn't offer.
  if (body.skipDate !== undefined) {
    const sent = new Date(body.skipDate);
    if (isNaN(sent.getTime())) return res.status(400).json({ error: 'Invalid skipDate' });
    if (!isValidRule(result.task.recurrenceRule))
      return res.status(400).json({ error: 'Only a recurring to-do has days to skip' });
    const occurrence = snapToOccurrence(result.task, sent, req.timeZone);
    const isThis = matchesOccurrence(result.task, occurrence, req.timeZone);
    const current = result.task.skippedDates || [];
    const next = current.some(isThis) ? current : [...current, occurrence.toISOString()];
    // A skipped day can't also be a completed one.
    const completed = (result.task.completedDates || []).filter((d) => !isThis(d));
    const task = await prisma.task.update({
      where: { id: req.params.id },
      data: { skippedDates: next, completedDates: completed },
      include: taskInclude,
    });
    const payload = serializeTask(task);
    emitScoped(result.list, 'task:updated', payload);
    return res.json(payload);
  }

  const built = buildTaskData(body, { partial: true });
  if (built.error) return res.status(400).json({ error: built.error });
  const { data } = built;

  const scheduleError = validateSchedule({ ...result.task, ...data });
  if (scheduleError) return res.status(400).json({ error: scheduleError });

  // A changed anchor or rule moves every occurrence, orphaning ticks that point at the old
  // instants. Re-anchor them onto the new schedule: days that still recur stay ticked, days
  // that no longer exist in the series are dropped.
  const SCHEDULE_KEYS = ['dueDate', 'scheduledStart', 'recurrenceRule'];
  if (SCHEDULE_KEYS.some((k) => k in data)) {
    const next = { ...result.task, ...data };
    if (next.recurrenceRule) {
      data.completedDates = remapOccurrenceDates(result.task.completedDates, next, req.timeZone);
      data.skippedDates = remapOccurrenceDates(result.task.skippedDates, next, req.timeZone);
    } else {
      // No longer a series — per-occurrence state has nothing left to refer to.
      data.completedDates = [];
      data.skippedDates = [];
    }
  }

  // Moving a task re-scopes it, so the target list drives the assignee check.
  let targetList = result.list;
  if (body.listId !== undefined && body.listId !== result.task.listId) {
    const target = await loadListAccess(body.listId, req.userId);
    if (target.error) return res.status(400).json({ error: 'Invalid target list' });
    targetList = target.list;
    data.listId = targetList.id;
  }

  if (body.assignedToId !== undefined) {
    const assignee = body.assignedToId || null;
    if (!(await isValidAssignee(assignee, targetList))) return res.status(400).json({ error: 'Invalid assignee' });
    data.assignedToId = assignee;
  } else if (targetList.id !== result.list.id && !(await isValidAssignee(result.task.assignedToId, targetList))) {
    data.assignedToId = null; // the old assignee isn't in the target scope — drop rather than reject
  }

  const task = await prisma.task.update({ where: { id: req.params.id }, data, include: taskInclude });
  const payload = serializeTask(task);

  // A cross-scope move leaves the old room and joins a new one, so mirror it as delete + create.
  if (targetList.groupId !== result.list.groupId || targetList.ownerId !== result.list.ownerId) {
    emitScoped(result.list, 'task:deleted', { id: task.id, listId: result.task.listId });
    emitScoped(targetList, 'task:created', payload);
  } else {
    emitScoped(targetList, 'task:updated', payload);
  }
  res.json(payload);
});

router.delete('/:listId/tasks/:id', async (req, res) => {
  const result = await loadEditableTask(req.params.id, req.params.listId, req.userId);
  if (result.error) return res.status(result.status).json({ error: result.error });
  await prisma.task.delete({ where: { id: req.params.id } });
  emitScoped(result.list, 'task:deleted', { id: req.params.id, listId: req.params.listId });
  res.status(204).end();
});

// Broadcasts a fresh task:updated (with current attachments) after an attachment change.
async function emitTaskUpdated(taskId) {
  const task = await prisma.task.findUnique({
    where: { id: taskId },
    include: { ...taskInclude, list: true },
  });
  if (task) emitScoped(task.list, 'task:updated', serializeTask(task));
}

module.exports = { router, serializeTask, placementFor, emitTaskUpdated };

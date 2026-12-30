import request from 'supertest';
import { app, tokenFor, bearer } from './helpers.js';

const auth = bearer(tokenFor());

// GET /calendar validates the date window before querying. GET /assigned-to-me and
// POST /:id/remind query immediately (no pre-DB guard beyond auth, covered by the 401 sweep).
describe('GET /api/tasks/calendar (pre-DB window validation)', () => {
  it('400 when start/end are missing', async () => {
    const res = await request(app).get('/api/tasks/calendar').set(auth);
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/start and end/i);
  });

  it('400 on invalid dates', async () => {
    const res = await request(app).get('/api/tasks/calendar?start=nope&end=nope').set(auth);
    expect(res.status).toBe(400);
  });

  it('400 when end is before start', async () => {
    const res = await request(app)
      .get('/api/tasks/calendar?start=2026-02-01T00:00:00Z&end=2026-01-01T00:00:00Z')
      .set(auth);
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/end must be after start/i);
  });
});
// PUT /order validates its body before touching the database.
describe('PUT /api/tasks/order (pre-DB body validation)', () => {
  const put = (body) => request(app).put('/api/tasks/order').set(auth).send(body);

  it('400 when taskIds is missing or empty', async () => {
    expect((await put({})).status).toBe(400);
    expect((await put({ taskIds: [] })).status).toBe(400);
  });

  it('400 on non-string or duplicate ids', async () => {
    expect((await put({ taskIds: ['a', 2] })).status).toBe(400);
    expect((await put({ taskIds: ['a', 'a'] })).status).toBe(400);
  });

  it('400 when too many ids are sent', async () => {
    const taskIds = Array.from({ length: 501 }, (_, i) => `t${i}`);
    expect((await put({ taskIds })).status).toBe(400);
  });

  it('401 without a token', async () => {
    const res = await request(app).put('/api/tasks/order').send({ taskIds: ['a'] });
    expect(res.status).toBe(401);
  });
});

import timeZone from '../src/middleware/timeZone.js';

const run = (header) => {
  const req = { get: (name) => (name === 'X-Time-Zone' ? header : undefined) };
  let called = false;
  timeZone(req, {}, () => { called = true; });
  return { tz: req.timeZone, called };
};

describe('timeZone middleware', () => {
  it('passes a valid zone through', () => {
    expect(run('America/Toronto')).toEqual({ tz: 'America/Toronto', called: true });
  });

  it('falls back to server time for a missing or unknown zone', () => {
    expect(run(undefined)).toEqual({ tz: undefined, called: true });
    expect(run('Mars/Olympus')).toEqual({ tz: undefined, called: true });
  });
});

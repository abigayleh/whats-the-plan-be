const { isValidTimeZone } = require('../lib/zonedTime');

// The viewer's IANA zone, so repeats expand on their calendar days rather than the server's.
// A missing or unknown header leaves it undefined, which falls back to server-local time.
module.exports = function timeZone(req, _res, next) {
  const tz = req.get('X-Time-Zone');
  req.timeZone = isValidTimeZone(tz) ? tz : undefined;
  next();
};

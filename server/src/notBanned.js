// Pure SQL, no db import: requestMatch and requestPulse take their database as
// an argument and must stay loadable without opening the real one.
export const BANNED = '(SELECT id FROM users WHERE suspended_at IS NOT NULL)';

/** SQL condition: this column holds the id of someone who is not banned. */
export const notBanned = (column) => `${column} NOT IN ${BANNED}`;

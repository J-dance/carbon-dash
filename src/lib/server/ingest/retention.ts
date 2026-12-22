/**
 * How many days of data the app keeps. One number for both places that need it, so they always
 * agree: the backfill loads this many days, and lazy refresh never reaches back further than
 * this to fill a gap.
 */
export const RETENTION_DAYS = 90

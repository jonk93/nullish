import * as z from "zod";

// DateCodec sends the local calendar day. Bare ISO dates parse as UTC, which
// would submit the previous day from a browser west of UTC.
export const FormDateSchema = z.iso.date().transform((day) => new Date(`${day}T00:00:00`));

import { z } from 'zod';

export const MIN_PASSWORD = 8;

/** A password being chosen (existing shorter ones still log in) */
export const newPassword = z.string().min(MIN_PASSWORD, `The password needs at least ${MIN_PASSWORD} characters`).max(512);

import { z } from 'zod'

// Anmeldung, Bootstrap und CLI verwenden dieselbe Schreibweise für die Konto-E-Mail.
export const emailSchema = z.string().trim().toLowerCase().max(254).pipe(z.email())
export const passwordSchema = z.string().min(15).max(128)
export const roleSchema = z.enum(['ADMIN', 'USER'])

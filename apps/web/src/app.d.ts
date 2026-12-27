import type { Session } from "$lib/server/session";

declare global {
  namespace App {
    interface Locals { session: Session | null; lang: import("$lib/i18n").Lang; accounting?: import("@kuber/contracts/accounting-period").AccountingPeriod }
    interface Platform { req?: import("node:http").IncomingMessage }
    interface Error { message: string; code?: string }
  }
}
export {};

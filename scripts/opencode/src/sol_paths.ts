/**
 * Sol sign-in control paths and request limits shared by control
 * (`sol_signin.ts`) and the router-side board proxy (`board_sol_signin.ts`).
 *
 * Kept separate from `sol_signin.ts` so the router bundle can import the
 * paths without pulling in control-only modules.
 */

export const SOL_SIGNIN_STATUS_PATH = "/api/sol-signin/status";
export const SOL_SIGNIN_START_PATH = "/api/sol-signin/start";
export const SOL_SIGNIN_CANCEL_PATH = "/api/sol-signin/cancel";
export const SOL_SIGNIN_FINISH_PATH = "/api/sol-signin/finish";

export const SOL_BODY_MAX_BYTES = 16_384;
export const SOL_CALLBACK_URL_MAX_LENGTH = 8_192;

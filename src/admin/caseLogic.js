// The case logic lives in backend/shared/caseLogic.mjs so the server's
// /api/v1 (used by Muse) computes stages and dashboard counts with the exact
// same code the admin UI uses. Edit it there.
export * from '../../backend/shared/caseLogic.mjs';

// BRC name-control / NJ tax-id math lives in ../brcLookup (the client signup
// wizard uses it too); re-exported so `import { nameControl } from './caseLogic'`
// keeps working.
export { nameControl, njTaxId } from '../brcLookup';

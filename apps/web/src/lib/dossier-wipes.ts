// Folding a dossier's wipes lives in the domain, where the dossier service runs
// it before validation (#828). The page needs only these two.
export { reportKey, sortWipes } from "@slashwho/domain/dossier-wipes";

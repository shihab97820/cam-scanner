/* Firebase web settings for Saved Text sync. These are public identifiers (safe in a public repo):
 * the data is protected by firestore.rules, so each Google account can only read and write its own texts.
 * webClientId = the "Web client" OAuth client ID (used by Google sign-in in the Android app). */
export const firebaseConfig = {
  apiKey: '',
  authDomain: '',
  projectId: '',
  appId: '',
  webClientId: ''
};

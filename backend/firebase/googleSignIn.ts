import {
  GoogleAuthProvider,
  linkWithPopup,
  reauthenticateWithPopup,
  signInWithPopup,
  type Auth,
  type User,
} from 'firebase/auth';

function googleProvider() {
  const provider = new GoogleAuthProvider();
  provider.setCustomParameters({ prompt: 'select_account' });
  return provider;
}

export async function signInWithGoogleProvider(auth: Auth) {
  return signInWithPopup(auth, googleProvider());
}

export async function linkGoogleProvider(user: User) {
  return linkWithPopup(user, googleProvider());
}

export async function reauthenticateGoogleUser(user: User) {
  return reauthenticateWithPopup(user, googleProvider());
}

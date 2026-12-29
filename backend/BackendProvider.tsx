import React, { createContext, useContext, useEffect, useMemo, useState } from 'react';
import {
  createUserWithEmailAndPassword,
  getAdditionalUserInfo,
  onAuthStateChanged,
  sendPasswordResetEmail,
  signInWithEmailAndPassword,
  signOut as firebaseSignOut,
  type User,
} from 'firebase/auth';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { StyleSheet, Text, View } from 'react-native';
import { auth, isFirebaseConfigured } from './firebase/client';
import { linkGoogleProvider, signInWithGoogleProvider } from './firebase/googleSignIn';
import { deleteFirebaseAccount } from './firebase/deleteAccount';
import type { AuthFlow, BackendAuth } from './contracts';

type AuthContextValue = BackendAuth & {
  user: User | null;
  googleLinked: boolean;
  signInWithGoogle: () => Promise<{ isNewUser: boolean; name?: string }>;
  deleteAccount: (password?: string, onProgress?: (stage: string) => void) => Promise<void>;
  linkGoogleAccount: () => Promise<void>;
};
const AuthContext = createContext<AuthContextValue | null>(null);

function FirebaseAuthBridge({ children }: React.PropsWithChildren) {
  const [user, setUser] = useState<User | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [userRevision, setUserRevision] = useState(0);

  useEffect(() => {
    if (!auth) {
      setIsLoading(false);
      return;
    }
    return onAuthStateChanged(auth, (nextUser) => {
      setUser(nextUser);
      setIsLoading(false);
    }, () => setIsLoading(false));
  }, []);

  const value = useMemo<AuthContextValue>(() => ({
    user,
    isLoading,
    isAuthenticated: Boolean(user),
    googleLinked: Boolean(user?.providerData.some((provider) => provider.providerId === 'google.com')),
    signIn: async (email: string, password: string, flow: AuthFlow) => {
      if (!auth) throw new Error('Firebase is not configured for this build.');
      try {
        const credential = flow === 'signUp'
          ? await createUserWithEmailAndPassword(auth, email, password)
          : await signInWithEmailAndPassword(auth, email, password);
        if (credential.user.email) {
          void AsyncStorage.setItem('repday.lastEmail', credential.user.email).catch(() => {});
        }
        return { isNewUser: flow === 'signUp' || Boolean(getAdditionalUserInfo(credential)?.isNewUser), name: credential.user.displayName || credential.user.email?.split('@')[0]?.replace(/[._-]+/g, ' ') };
      } catch (error) {
        const code = (error as { code?: string }).code;
        if (code === 'auth/email-already-in-use') throw new Error('An account already exists for this email. Sign in instead (or use Forgot password?).');
        if (code === 'auth/invalid-email') throw new Error('Enter a valid email address.');
        if (code === 'auth/weak-password') throw new Error('Use a password with at least 8 characters.');
        if (code === 'auth/invalid-credential' || code === 'auth/wrong-password' || code === 'auth/user-not-found') {
          throw new Error('Incorrect email or password. Double-check your details, use Forgot password?, or try Continue with Google.');
        }
        if (code === 'auth/too-many-requests') throw new Error('Too many sign-in attempts. Wait a few minutes or reset your password.');
        if (code === 'auth/network-request-failed') throw new Error('No internet connection. Check your network and try again.');
        if (code === 'auth/user-disabled') throw new Error('This account has been disabled. Contact support for help.');
        throw new Error(flow === 'signIn' ? 'Couldn’t sign in right now. Please try again.' : 'Couldn’t create your account right now. Please try again.');
      }
    },
    signInWithGoogle: async () => {
      if (!auth) throw new Error('Firebase is not configured for this build.');
      try {
        const credential = await signInWithGoogleProvider(auth);
        if (credential.user.email) {
          void AsyncStorage.setItem('repday.lastEmail', credential.user.email).catch(() => {});
        }
        return { isNewUser: Boolean(getAdditionalUserInfo(credential)?.isNewUser), name: credential.user.displayName || credential.user.email?.split('@')[0]?.replace(/[._-]+/g, ' ') };
      } catch (error) {
        const code = (error as { code?: string }).code;
        // If Firebase reports the Google provider is already linked on an already-authenticated user,
        // recover cleanly instead of blocking sign-in.
        if (code === 'auth/provider-already-linked') {
          if (auth.currentUser) {
            await auth.currentUser.reload().catch(() => {});
            setUser(auth.currentUser);
            setUserRevision((revision) => revision + 1);
            return {
              isNewUser: false,
              name: auth.currentUser.displayName || auth.currentUser.email?.split('@')[0]?.replace(/[._-]+/g, ' '),
            };
          }
          throw new Error('This Google account is already linked to a Repday account. Sign in with your email and password, or use Forgot password?.');
        }
        if (code === 'auth/account-exists-with-different-credential' || code === 'auth/credential-already-in-use' || code === 'auth/email-already-in-use') {
          throw new Error('An account already exists for this email. Sign in with your email and password (or use Forgot password?), then link Google from Profile.');
        }
        if (code === 'auth/popup-blocked') throw new Error('Your browser blocked the Google sign-in popup. Allow popups for Repday and try again.');
        if (code === 'auth/popup-closed-by-user' || code === 'auth/cancelled-popup-request') throw new Error('Google sign-in was cancelled. Tap Continue with Google to try again.');
        if (code === 'auth/unauthorized-domain') throw new Error('Google sign-in is not enabled on this domain yet. Use email and password instead.');
        if (code === 'auth/network-request-failed') throw new Error('No internet connection. Check your network and try again.');
        if (code === 'auth/too-many-requests') throw new Error('Too many sign-in attempts. Wait a few minutes and try again.');
        if (code === 'auth/user-disabled') throw new Error('This account has been disabled. Contact support for help.');
        throw new Error('Couldn’t sign in with Google right now. Try again or sign in with email and password.');
      }
    },
    sendPasswordReset: async (email: string) => {
      if (!auth) throw new Error('Firebase is not configured for this build.');
      const trimmed = email.trim();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed)) {
        throw new Error('Enter a valid email address.');
      }
      try {
        await sendPasswordResetEmail(auth, trimmed);
      } catch (error) {
        const code = (error as { code?: string }).code;
        // Avoid revealing whether an email is registered (prevents account enumeration).
        if (code === 'auth/user-not-found') return;
        if (code === 'auth/invalid-email') throw new Error('Enter a valid email address.');
        if (code === 'auth/too-many-requests') throw new Error('Too many reset attempts. Wait a few minutes and try again.');
        if (code === 'auth/network-request-failed') throw new Error('No internet connection. Check your network and try again.');
        throw new Error('Could not send the reset link right now. Please try again.');
      }
    },
    linkGoogleAccount: async () => {
      if (!auth?.currentUser) throw new Error('Sign in before linking a Google account.');
      try {
        const result = await linkGoogleProvider(auth.currentUser);
        await result.user.reload();
        // Firebase mutates the existing User object in place after linking.
        // A revision guarantees the profile re-renders with the new provider.
        setUser(auth.currentUser);
        setUserRevision((revision) => revision + 1);
      } catch (error) {
        const code = (error as { code?: string }).code;
        if (code === 'auth/provider-already-linked') {
          await auth.currentUser.reload().catch(() => {});
          setUser(auth.currentUser);
          setUserRevision((revision) => revision + 1);
          return;
        }
        if (code === 'auth/credential-already-in-use' || code === 'auth/email-already-in-use') {
          throw new Error('That Google account is already linked to another Repday account.');
        }
        if (code === 'auth/popup-blocked') throw new Error('Your browser blocked the Google popup. Allow popups for Repday and try again.');
        if (code === 'auth/popup-closed-by-user' || code === 'auth/cancelled-popup-request') throw new Error('Google linking was cancelled.');
        if (code === 'auth/unauthorized-domain') throw new Error('Google linking is not enabled on this domain yet.');
        if (code === 'auth/network-request-failed') throw new Error('No internet connection. Check your network and try again.');
        throw new Error('Couldn’t link your Google account right now. Please try again.');
      }
    },
    signOut: async () => {
      if (auth?.currentUser?.email) {
        await AsyncStorage.setItem('repday.lastEmail', auth.currentUser.email).catch(() => {});
      }
      if (auth) await firebaseSignOut(auth);
    },
    deleteAccount: async (password?: string, onProgress?: (stage: string) => void) => {
      if (!auth?.currentUser) throw new Error('Sign in before deleting your account.');
      await deleteFirebaseAccount(auth.currentUser, password, onProgress);
      await AsyncStorage.removeItem('repday.lastEmail').catch(() => {});
    },
  }), [user, userRevision, isLoading]);

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useBackendAuth(): AuthContextValue {
  const context = useContext(AuthContext);
  if (!context) throw new Error('useBackendAuth must be used inside BackendProvider.');
  return context;
}

export function BackendProvider({ children }: React.PropsWithChildren) {
  if (!isFirebaseConfigured || !auth) return <BackendSetup/>;
  return <FirebaseAuthBridge>{children}</FirebaseAuthBridge>;
}

export const isBackendConfigured = isFirebaseConfigured;

export function BackendSetup() {
  return <View style={styles.setup}>
    <View style={styles.logo}><Text style={styles.logoText}>R</Text></View>
    <Text style={styles.title}>Connect your Firebase project</Text>
    <Text style={styles.body}>Add the Firebase app values from your Firebase project to the EXPO_PUBLIC_FIREBASE_* entries in .env.local, enable Email/Password sign-in, then restart Expo.</Text>
  </View>;
}

const styles = StyleSheet.create({
  setup: { flex: 1, backgroundColor: '#fff', justifyContent: 'center', paddingHorizontal: 30, maxWidth: 480, width: '100%', alignSelf: 'center' },
  logo: { width: 48, height: 48, borderRadius: 16, backgroundColor: '#17191d', alignItems: 'center', justifyContent: 'center', marginBottom: 18 },
  logoText: { color: '#fff', fontSize: 28, fontWeight: '800' },
  title: { color: '#17191d', fontSize: 32, fontWeight: '700' },
  body: { color: '#77808a', fontSize: 17, lineHeight: 24, marginTop: 10 },
});

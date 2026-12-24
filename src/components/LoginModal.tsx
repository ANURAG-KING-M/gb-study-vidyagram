import React, { useState, useEffect } from 'react';
import {
  X,
  LogIn,
  LogOut,
  RefreshCw,
  CheckCircle,
  AlertCircle,
  User,
  Lock,
  KeyRound,
  Eye,
  EyeOff,
  Server
} from 'lucide-react';
import type { AuthStatusResponse, Batch, UserSession } from '../types.ts';
import { APP_ICON } from '../utils/helpers.ts';

interface LoginModalProps {
  isOpen: boolean;
  required?: boolean;
  onClose: () => void;
  session: UserSession | null;
  enrolledCount: number;
  onLoginSuccess: (payload: {
    session: UserSession;
    enrolledIds: string[];
    batches?: Batch[];
  }) => void;
  onSyncNow: () => Promise<void>;
  onLogout: () => Promise<void>;
  notice?: string | null;
}

export const LoginModal: React.FC<LoginModalProps> = ({
  isOpen,
  required = false,
  onClose,
  session,
  enrolledCount,
  onLoginSuccess,
  onSyncNow,
  onLogout,
  notice = null
}) => {
  const [loginId, setLoginId] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [rememberMe, setRememberMe] = useState(true);
  const [preAuthToken, setPreAuthToken] = useState<string | null>(null);
  const [otp, setOtp] = useState('');
  const [loggingIn, setLoggingIn] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [loggingOut, setLoggingOut] = useState(false);
  const [connectedTo, setConnectedTo] = useState('https://www.vidyagram.online');
  const [status, setStatus] = useState<{ type: 'info' | 'success' | 'error'; msg: string } | null>(null);

  useEffect(() => {
    if (isOpen || required) {
      setStatus(!session && notice ? { type: 'error', msg: notice } : null);
      setPreAuthToken(null);
      setOtp('');
      fetch('/api/auth/status', { cache: 'no-store' })
        .then((r) => (r.ok ? (r.json() as Promise<AuthStatusResponse>) : null))
        .then((data) => {
          if (data?.connectedTo) setConnectedTo(data.connectedTo);
        })
        .catch(() => {});
    }
  }, [isOpen, required, notice, session]);

  if (!isOpen && !required) return null;

  const handleLoginSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmedId = loginId.trim();
    if (!trimmedId || !password) {
      setStatus({ type: 'error', msg: 'Please enter both your Vidyagram ID and password.' });
      return;
    }

    setLoggingIn(true);
    setStatus({ type: 'info', msg: 'Signing in to Vidyagram...' });
    try {
      const res = await fetch('/api/auth/login', {
        method: 'POST',
        credentials: 'same-origin',
        headers: {
          'Content-Type': 'application/json',
          'X-Requested-With': 'XMLHttpRequest'
        },
        body: JSON.stringify({
          loginId: trimmedId,
          password,
          rememberMe
        })
      });

      const data = (await res.json().catch(() => ({}))) as {
        success?: boolean;
        requiresOtp?: boolean;
        preAuthToken?: string;
        msg?: string;
        error?: string;
        session?: UserSession;
        enrolledIds?: string[];
      };

      // Clear password from memory immediately after sending
      setPassword('');
      setShowPassword(false);

      if (res.status === 503) {
        setStatus({
          type: 'error',
          msg: data.msg || 'Vidyagram server returned 503 (Service Temporarily Unavailable). Please wait a moment and try again.'
        });
        return;
      }

      if (data.requiresOtp && data.preAuthToken) {
        setPreAuthToken(data.preAuthToken);
        setStatus({
          type: 'info',
          msg: data.msg || 'Enter the 4-digit OTP sent to your registered mobile.'
        });
        return;
      }

      if (!res.ok || !data.success || !data.session) {
        setStatus({
          type: 'error',
          msg: data.msg || data.error || 'Invalid Vidyagram ID or password.'
        });
        return;
      }

      onLoginSuccess({
        session: data.session,
        enrolledIds: Array.isArray(data.enrolledIds) ? data.enrolledIds : [],
        batches: Array.isArray((data as { batches?: Batch[] }).batches)
          ? (data as { batches?: Batch[] }).batches
          : undefined
      });
      setStatus({ type: 'success', msg: 'Logged in! Loading your batches...' });
      if (!required) {
        setTimeout(() => onClose(), 350);
      }
    } catch {
      setPassword('');
      setStatus({ type: 'error', msg: 'Network error while connecting to Vidyagram.' });
    } finally {
      setLoggingIn(false);
    }
  };

  const handleOtpSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanedOtp = otp.trim();
    if (!cleanedOtp || !preAuthToken) {
      setStatus({ type: 'error', msg: 'Please enter the 4-digit OTP.' });
      return;
    }

    setLoggingIn(true);
    setStatus({ type: 'info', msg: 'Verifying OTP...' });
    try {
      const res = await fetch('/api/auth/verify_otp', {
        method: 'POST',
        credentials: 'same-origin',
        headers: {
          'Content-Type': 'application/json',
          'X-Requested-With': 'XMLHttpRequest'
        },
        body: JSON.stringify({
          otp: cleanedOtp,
          preAuthToken,
          loginId: loginId.trim(),
          rememberMe
        })
      });

      const data = (await res.json().catch(() => ({}))) as {
        success?: boolean;
        msg?: string;
        session?: UserSession;
        enrolledIds?: string[];
      };

      if (res.status === 503) {
        setStatus({
          type: 'error',
          msg: data.msg || 'Vidyagram server returned 503 (Service Temporarily Unavailable). Please try again in a moment.'
        });
        return;
      }

      if (!res.ok || !data.success || !data.session) {
        setStatus({ type: 'error', msg: data.msg || 'Wrong OTP. Please try again.' });
        return;
      }

      setPreAuthToken(null);
      setOtp('');
      onLoginSuccess({
        session: data.session,
        enrolledIds: Array.isArray(data.enrolledIds) ? data.enrolledIds : [],
        batches: Array.isArray((data as { batches?: Batch[] }).batches)
          ? (data as { batches?: Batch[] }).batches
          : undefined
      });
      setStatus({ type: 'success', msg: 'Logged in! Loading your batches...' });
      if (!required) {
        setTimeout(() => onClose(), 350);
      }
    } catch {
      setStatus({ type: 'error', msg: 'Network error while verifying OTP.' });
    } finally {
      setLoggingIn(false);
    }
  };

  const handleManualSync = async () => {
    setSyncing(true);
    setStatus(null);
    try {
      await onSyncNow();
      setStatus({ type: 'success', msg: 'Your batches refreshed from Vidyagram.' });
    } catch (err: unknown) {
      const e = err as Error;
      setStatus({ type: 'error', msg: e.message || 'Could not refresh batches right now.' });
    } finally {
      setSyncing(false);
    }
  };

  const handleLogoutClick = async () => {
    setLoggingOut(true);
    try {
      await onLogout();
      setPassword('');
      setPreAuthToken(null);
      setOtp('');
      setStatus({ type: 'info', msg: 'Logged out.' });
    } finally {
      setLoggingOut(false);
    }
  };

  const cardContent = (
    <div className="relative w-full max-w-md bg-[#0d0f15] border border-white/10 rounded-3xl p-6 sm:p-7 shadow-2xl z-10 overflow-hidden">
      {!required && (
        <button
          onClick={onClose}
          className="absolute top-4 right-4 p-2 text-zinc-400 hover:text-white rounded-full bg-white/5 hover:bg-white/10 transition-colors"
          aria-label="Close"
        >
          <X className="w-5 h-5" />
        </button>
      )}

      {required && (
        <div className="flex items-center gap-2.5 mb-5">
          <div className="w-9 h-9 rounded-xl overflow-hidden bg-white/10 ring-1 ring-white/15 shrink-0">
            <img
              src={APP_ICON}
              alt="L2R STUDY"
              className="w-full h-full object-cover"
              referrerPolicy="no-referrer"
              onError={(e) => {
                (e.target as HTMLElement).style.display = 'none';
              }}
            />
          </div>
          <div>
            <span className="font-heading font-bold text-base tracking-[0.16em] text-[#f3d18d] uppercase block leading-none">
              L2R STUDY
            </span>
            <span className="text-[10px] text-zinc-400 tracking-wide">
              Vidyagram Student Portal
            </span>
          </div>
        </div>
      )}

      <div className="mb-4">
        <p className="text-[11px] font-bold tracking-[0.18em] uppercase text-blue-400 mb-1">
          VIDYAGRAM ACCOUNT
        </p>
        <h2 className="text-xl font-bold text-white font-heading">
          {session ? 'Account & Session' : preAuthToken ? 'Verify Login OTP' : 'Sign In to Vidyagram'}
        </h2>
        <p className="text-xs text-zinc-400 mt-1">
          {session
            ? 'This device stays logged in independently until it expires or you click Logout.'
            : preAuthToken
            ? 'Your account requires a one-time verification code to finish signing in.'
            : 'Enter your Vidyagram ID (mobile or email) and password to unlock your own batches and lectures.'}
        </p>
      </div>

      <div className="mb-4 px-3 py-2 rounded-xl bg-[#131620] border border-white/[0.07] flex items-center justify-between gap-2 text-[11px]">
        <div className="flex items-center gap-2 min-w-0">
          <Server className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
          <span className="text-zinc-300 truncate">{connectedTo.replace(/^https?:\/\//, '')}</span>
        </div>
        <span className="text-emerald-400 font-semibold whitespace-nowrap shrink-0">
          {session ? 'Signed In' : 'Connected'}
        </span>
      </div>

      {status && (
        <div
          className={`mb-4 px-3.5 py-2.5 rounded-xl text-xs flex items-start gap-2 border ${
            status.type === 'error'
              ? 'bg-rose-500/10 text-rose-300 border-rose-500/25'
              : status.type === 'success'
              ? 'bg-emerald-500/10 text-emerald-300 border-emerald-500/25'
              : 'bg-blue-500/10 text-blue-300 border-blue-500/25'
          }`}
        >
          {status.type === 'error' ? (
            <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
          ) : (
            <CheckCircle className="w-4 h-4 shrink-0 mt-0.5" />
          )}
          <span className="leading-relaxed">{status.msg}</span>
        </div>
      )}

      {session ? (
        <div className="space-y-4">
          <div className="bg-[#131620] border border-white/[0.07] rounded-2xl p-4 space-y-2.5 text-xs">
            <div className="flex items-center justify-between">
              <span className="text-zinc-400">Account</span>
              <span className="text-white font-semibold">{session.firstName || session.loginId}</span>
            </div>
            <div className="flex items-center justify-between">
              <span className="text-zinc-400">Vidyagram ID</span>
              <span className="text-zinc-300 font-mono text-[11px]">{session.userId}</span>
            </div>
            <div className="flex items-center justify-between">
              <span className="text-zinc-400">Saved Batches</span>
              <span className="text-emerald-400 font-semibold">{enrolledCount}</span>
            </div>
            <div className="flex items-center justify-between">
              <span className="text-zinc-400">Session</span>
              <span className="text-zinc-200 font-medium">
                {session.rememberMe ? 'Remember Me (30 days)' : 'This session (24h)'}
              </span>
            </div>
            {session.expiresAt && (
              <div className="flex items-center justify-between">
                <span className="text-zinc-400">Valid Until</span>
                <span className="text-zinc-300">
                  {new Date(session.expiresAt).toLocaleDateString(undefined, {
                    day: 'numeric',
                    month: 'short',
                    year: 'numeric'
                  })}
                </span>
              </div>
            )}
          </div>

          <div className="flex flex-col sm:flex-row gap-2.5">
            <button
              type="button"
              onClick={handleManualSync}
              disabled={syncing}
              className="flex-1 py-3 px-4 rounded-xl bg-white hover:bg-zinc-100 text-[#07080c] text-xs font-bold flex items-center justify-center gap-2 transition-colors disabled:opacity-60"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${syncing ? 'animate-spin' : ''}`} />
              <span>{syncing ? 'Refreshing...' : 'Refresh My Batches'}</span>
            </button>

            <button
              type="button"
              onClick={handleLogoutClick}
              disabled={loggingOut}
              className="py-3 px-4 rounded-xl bg-white/5 hover:bg-white/10 text-zinc-200 border border-white/10 text-xs font-semibold flex items-center justify-center gap-2 transition-colors disabled:opacity-60"
            >
              <LogOut className="w-3.5 h-3.5" />
              <span>{loggingOut ? 'Logging out...' : 'Logout'}</span>
            </button>
          </div>
        </div>
      ) : preAuthToken ? (
        <form onSubmit={handleOtpSubmit} className="space-y-4">
          <div>
            <label className="block text-xs font-medium text-zinc-300 mb-1.5">
              Verification OTP
            </label>
            <div className="relative">
              <KeyRound className="w-4 h-4 text-zinc-500 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="text"
                inputMode="numeric"
                placeholder="Enter 4-digit OTP"
                value={otp}
                onChange={(e) => setOtp(e.target.value)}
                className="w-full bg-[#131620] border border-white/[0.08] text-white text-sm rounded-xl pl-10 pr-3 py-2.5 placeholder:text-zinc-500 focus:outline-none focus:border-white/25"
              />
            </div>
          </div>

          <button
            type="submit"
            disabled={loggingIn}
            className="w-full py-3 px-4 rounded-xl bg-white hover:bg-zinc-100 text-[#07080c] font-bold text-sm flex items-center justify-center gap-2 transition-colors disabled:opacity-60"
          >
            <LogIn className="w-4 h-4" />
            <span>{loggingIn ? 'Verifying...' : 'Verify & Login'}</span>
          </button>

          <button
            type="button"
            onClick={() => {
              setPreAuthToken(null);
              setOtp('');
              setStatus(null);
            }}
            className="w-full py-2 text-xs text-zinc-400 hover:text-white transition-colors"
          >
            ← Back to ID &amp; Password
          </button>
        </form>
      ) : (
        <form onSubmit={handleLoginSubmit} className="space-y-4">
          <div>
            <label className="block text-xs font-medium text-zinc-300 mb-1.5">
              Vidyagram ID (Mobile or Email)
            </label>
            <div className="relative">
              <User className="w-4 h-4 text-zinc-500 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="text"
                autoComplete="username"
                placeholder="Enter mobile number or email"
                value={loginId}
                onChange={(e) => setLoginId(e.target.value)}
                className="w-full bg-[#131620] border border-white/[0.08] text-white text-sm rounded-xl pl-10 pr-3 py-2.5 placeholder:text-zinc-500 focus:outline-none focus:border-white/25"
              />
            </div>
          </div>

          <div>
            <label className="block text-xs font-medium text-zinc-300 mb-1.5">
              Password
            </label>
            <div className="relative">
              <Lock className="w-4 h-4 text-zinc-500 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type={showPassword ? 'text' : 'password'}
                autoComplete="current-password"
                placeholder="Enter your password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                className="w-full bg-[#131620] border border-white/[0.08] text-white text-sm rounded-xl pl-10 pr-10 py-2.5 placeholder:text-zinc-500 focus:outline-none focus:border-white/25"
              />
              <button
                type="button"
                onClick={() => setShowPassword((prev) => !prev)}
                aria-label={showPassword ? 'Hide password' : 'Show password'}
                className="absolute right-2.5 top-1/2 -translate-y-1/2 p-1 text-zinc-400 hover:text-white transition-colors"
              >
                {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
              </button>
            </div>
          </div>

          <label className="flex items-center gap-2.5 cursor-pointer select-none text-xs text-zinc-300">
            <input
              type="checkbox"
              checked={rememberMe}
              onChange={(e) => setRememberMe(e.target.checked)}
              className="w-4 h-4 rounded border-white/20 bg-[#131620] text-blue-500 focus:ring-0 focus:ring-offset-0 accent-blue-500"
            />
            <span>Remember me on this device (30 days)</span>
          </label>

          <button
            type="submit"
            disabled={loggingIn}
            className="w-full py-3 px-4 rounded-xl bg-white hover:bg-zinc-100 text-[#07080c] font-bold text-sm flex items-center justify-center gap-2 transition-colors disabled:opacity-60"
          >
            <LogIn className="w-4 h-4" />
            <span>{loggingIn ? 'Signing in...' : 'Login to Vidyagram'}</span>
          </button>
        </form>
      )}
    </div>
  );

  if (required) {
    return (
      <div className="min-h-screen w-full flex items-center justify-center p-4 page-bg">
        {cardContent}
      </div>
    );
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-md">
      <div className="absolute inset-0" onClick={onClose} />
      {cardContent}
    </div>
  );
};

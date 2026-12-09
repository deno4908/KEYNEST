import { useEffect, useState } from 'react';
import { api } from './api';
import { Recaptcha } from './Recaptcha';

export function useFormCaptcha(active = true) {
  const [config, setConfig] = useState<{ enabled: boolean; site_key: string | null } | null>(null);
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  const [token, setToken] = useState('');
  const [version, setVersion] = useState(0);
  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    setConfig(null); setError(''); setToken('');
    api<{ captcha: { enabled: boolean; site_key: string | null } }>('/config', { signal: controller.signal })
      .then(({ captcha }) => {
        if (typeof captcha?.enabled !== 'boolean' || (captcha.enabled && !captcha.site_key))
          throw new Error('Cấu hình xác minh chưa sẵn sàng. Vui lòng thử lại.');
        setConfig(captcha);
      }).catch(error => { if (!controller.signal.aborted) setError(error.message); });
    return () => controller.abort();
  }, [active, attempt]);
  return { active, config, error, token, version, setToken,
    blocked: active && (!config || (config.enabled && !token)),
    headers: token ? { 'X-Captcha-Token': token } : {} as Record<string, string>,
    reset: () => { setToken(''); setVersion(value => value + 1); },
    retry: () => setAttempt(value => value + 1),
  };
}

export function FormCaptcha({ verification }: { verification: ReturnType<typeof useFormCaptcha> }) {
  if (!verification.active) return null;
  if (verification.error) return <div className="form-captcha">
    <p className="form-error" role="alert">{verification.error}</p>
    <button type="button" className="text-button" onClick={verification.retry}>Tải lại xác minh</button>
  </div>;
  if (!verification.config) return <p className="muted" role="status">Đang tải xác minh…</p>;
  return verification.config.enabled && verification.config.site_key
    ? <div className="form-captcha"><Recaptcha key={verification.version} siteKey={verification.config.site_key} onToken={verification.setToken} /></div>
    : null;
}

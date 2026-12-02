import { useEffect, useState } from 'react';
import { deviceApi, type DeviceView } from '../api';
import { relative } from '../format';
import { m } from '../messages';

export function DevicesSettings({ toast }: { toast: (text: string) => void }) {
  const c = m.forge.config.devices;
  const [devices, setDevices] = useState<DeviceView[]>([]);
  const [pair, setPair] = useState<{ url: string; expiresAt: string } | null>(null);
  const [qr, setQr] = useState('');
  const [now, setNow] = useState(Date.now());
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let active = true;
    const read = () => void deviceApi.list().then(data => { if (active) { setDevices(data.devices); setFailed(false); } }, () => { if (active) setFailed(true); });
    read();
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    const refresh = window.setInterval(read, 10000);
    return () => { active = false; window.clearInterval(timer); window.clearInterval(refresh); };
  }, []);
  const remaining = pair ? Math.max(0, Math.ceil((Date.parse(pair.expiresAt) - now) / 1000)) : 0;
  const add = async () => {
    setBusy(true);
    try {
      const next = await deviceApi.pair();
      const { default: QRCode } = await import('qrcode');
      const image = await QRCode.toDataURL(next.url, { width: 240, margin: 2, errorCorrectionLevel: 'M' });
      setPair(next); setQr(image); setNow(Date.now()); setFailed(false);
    } catch { setFailed(true); }
    finally { setBusy(false); }
  };
  return <div className="device-settings">
    <button className="b p" disabled={busy} onClick={() => void add()}>{c.add}</button>
    {failed && <p role="alert" className="muted">{c.failed}</p>}
    {pair && <div className="device-pair" data-pair>
      {remaining > 0 ? <>
        <img src={qr} width={240} height={240} alt="QR" />
        <p>{c.expires} {Math.floor(remaining / 60)}:{String(remaining % 60).padStart(2, '0')}</p>
        <code>{pair.url}</code>
        <button className="b" onClick={() => void navigator.clipboard.writeText(pair.url).then(() => toast(c.copied))}>{c.copy}</button>
      </> : <p>{c.expired}</p>}
    </div>}
    {!devices.length && <p className="muted">{c.none}</p>}
    <div className="device-list">{devices.map(device => <div className="setr" key={device.id} data-device={device.id}>
      <div><b>{device.name}</b><small>{device.platform === 'ios' ? 'iPhone' : 'Mac'} · {c.lastSeen} {relative(device.lastSeenAt, now)} · {device.push ? c.pushOn : c.pushOff}</small></div>
      <button className="b quiet" onClick={() => void deviceApi.revoke(device.id).then(() => setDevices(current => current.filter(item => item.id !== device.id)), () => setFailed(true))}>{c.revoke}</button>
    </div>)}</div>
  </div>;
}

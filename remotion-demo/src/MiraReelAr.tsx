import React, { useLayoutEffect, useRef, useState } from 'react';
import {
  AbsoluteFill,
  Audio,
  Easing,
  Img,
  continueRender,
  delayRender,
  interpolate,
  staticFile,
  useCurrentFrame,
  useVideoConfig,
} from 'remotion';
import './mira.css';

/**
 * MIRA 2.0 · THE EXPERIENCE, IN ARABIC, ON A PHONE (2 December 2026).
 *
 * One minute, 1080×1920, 30fps: the home with the lockup alone, a service
 * chosen as rows that settle into slate, the status line with its gold dot,
 * the service's name with the 7X mark once it begins, the journey card, a
 * slide to pay, and the confirmation. Drawn at the template's 390px and
 * scaled ×2.77, so every measurement is the product's own.
 */
export const REEL_AR_FPS = 30;
export const REEL_AR_DURATION = 60 * REEL_AR_FPS;

const W = 390;
const H = 693.33;
const S = 1080 / W;

const ease = Easing.inOut(Easing.cubic);
const out = Easing.out(Easing.cubic);
const sec = (s: number) => Math.round(s * REEL_AR_FPS);

/* ----- fonts: loaded before the first frame ----- */
function useFonts() {
  const [handle] = useState(() => delayRender('fonts'));
  useLayoutEffect(() => {
    const faces = [
      ['IBM Plex Sans Arabic', 'plex-sans-arabic-400-arabic.woff2', '400'],
      ['IBM Plex Sans Arabic', 'plex-sans-arabic-500-arabic.woff2', '500'],
      ['IBM Plex Sans Arabic', 'plex-sans-arabic-600-arabic.woff2', '600'],
      ['IBM Plex Sans Arabic', 'plex-sans-arabic-700-arabic.woff2', '700'],
      ['IBM Plex Sans', 'plex-sans-400-latin.woff2', '400'],
      ['IBM Plex Sans', 'plex-sans-500-latin.woff2', '500'],
      ['IBM Plex Sans', 'plex-sans-600-latin.woff2', '600'],
      ['IBM Plex Sans', 'plex-sans-700-latin.woff2', '700'],
    ] as const;
    Promise.all(
      faces.map(([fam, file, weight]) => {
        const f = new FontFace(fam, `url(${staticFile('fonts/' + file)})`, { weight });
        return f.load().then((loaded) => document.fonts.add(loaded));
      }),
    )
      .catch(() => undefined)
      .then(() => continueRender(handle));
  }, [handle]);
}

/* ----- small atoms ----- */
const Chev = () => (
  <svg className="chev" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M5 2.5l4.5 4.5L5 11.5" /></svg>
);
const Check = ({ size = 14 }: { size?: number }) => (
  <svg viewBox="0 0 16 16" width={size} height={size} fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M3.5 8.5l3 3 6-6.5" /></svg>
);
const Ticks = () => (
  <svg className="ticks" viewBox="0 0 18 12" fill="none" stroke="#4f86c6" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"><path d="M1 6.5l3.5 3.5L11 3" /><path d="M7 6.5l3.5 3.5L17 3" /></svg>
);
const Spin = ({ frame }: { frame: number }) => (
  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" style={{ transform: `rotate(${(frame * 12) % 360}deg)` }}>
    <path d="M12 3v4M12 17v4M3 12h4M17 12h4M5.6 5.6l2.8 2.8M15.6 15.6l2.8 2.8M5.6 18.4l2.8-2.8M15.6 8.4l2.8-2.8" opacity={0.9} />
  </svg>
);
const Lock = () => (
  <svg width="13" height="13" viewBox="0 0 16 16" fill="currentColor"><path d="M4 7V5a4 4 0 118 0v2h.5A1.5 1.5 0 0114 8.5v5A1.5 1.5 0 0112.5 15h-9A1.5 1.5 0 012 13.5v-5A1.5 1.5 0 013.5 7H4zm1.6 0h4.8V5a2.4 2.4 0 10-4.8 0v2z" /></svg>
);
const Menu = () => (
  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><path d="M4 7h16M4 12h16M4 17h16" /></svg>
);
const Person = () => (
  <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor"><path d="M12 12a4.5 4.5 0 100-9 4.5 4.5 0 000 9zm0 2c-4.4 0-8 2.2-8 5v1h16v-1c0-2.8-3.6-5-8-5z" /></svg>
);
const Time = ({ t, user }: { t: string; user?: boolean }) => (
  <span className="mr-time" style={{ alignSelf: 'flex-start' }}>
    {t}
    {user ? <Ticks /> : null}
  </span>
);

/* ----- the rise every block makes, from the template ----- */
function rise(frame: number, at: number, dur = 15): React.CSSProperties {
  const p = interpolate(frame, [at, at + dur], [0, 1], { extrapolateLeft: 'clamp', extrapolateRight: 'clamp', easing: Easing.bezier(0.32, 0.72, 0, 1) });
  return { opacity: p, transform: `translateY(${(1 - p) * 16}px)` };
}
function fade(frame: number, at: number, dur = 10, from = 0, to = 1) {
  return interpolate(frame, [at, at + dur], [from, to], { extrapolateLeft: 'clamp', extrapolateRight: 'clamp', easing: ease });
}

/* ----- the script ----- */
type Block = { at: number; node: (f: number) => React.ReactNode; gap?: number };

const T = {
  home: sec(3),
  greet: sec(3.6),
  rows1: sec(4.4),
  tap1: sec(7.6),
  user1: sec(8.3),
  status1: sec(9.0),
  think1: sec(10.4),
  journey: sec(12.0),
  mira2: sec(12.0),
  tap2: sec(15.6),
  user2: sec(16.3),
  status2: sec(17.0),
  mira3: sec(19.2),
  tap3: sec(22.4),
  user3: sec(23.1),
  status3: sec(23.8),
  card1: sec(26.0),
  ck: sec(30.4),
  tap4: sec(32.4),
  user4: sec(33.1),
  status4: sec(33.8),
  card2: sec(36.0),
  slide: sec(39.6),
  proc: sec(40.8),
  paid: sec(43.2),
  badge: sec(44.4),
  mira4: sec(45.6),
  rows5: sec(48.2),
  tap5: sec(51.4),
  outro: sec(54.0),
};

const Row: React.FC<{ label: string; sub?: string; state?: 'on' | 'off' | ''; style?: React.CSSProperties }> = ({ label, sub, state = '', style }) => (
  <div className={`mr-row ${state}`} style={style}>
    <span>
      {label}
      {sub ? <small>{sub}</small> : null}
    </span>
    {state === 'on' ? (
      <span className="check"><Check /></span>
    ) : (
      <Chev />
    )}
  </div>
);

function Choices({ frame, at, labels, subs, pickAt, picked }: { frame: number; at: number; labels: string[]; subs?: (string | undefined)[]; pickAt?: number; picked?: number }) {
  const chosen = pickAt !== undefined && frame >= pickAt;
  const settle = pickAt !== undefined ? fade(frame, pickAt, 8) : 0;
  return (
    <div className="mr-choices">
      {labels.map((l, i) => {
        const st = chosen ? (i === picked ? 'on' : 'off') : '';
        const base = rise(frame, at + i * 2, 13);
        const op = chosen && i !== picked ? 1 - 0.55 * settle : (base.opacity as number);
        return <Row key={i} label={l} sub={subs?.[i]} state={st} style={{ ...base, opacity: op }} />;
      })}
    </div>
  );
}

const MiraBubble: React.FC<{ frame: number; at: number; text: React.ReactNode; time: string; children?: React.ReactNode }> = ({ frame, at, text, time, children }) => (
  <div className="mr-msg mira" style={rise(frame, at)}>
    <div className="mr-bubble">
      <span>{text}</span>
      <Time t={time} />
    </div>
    {children}
  </div>
);
const UserBubble: React.FC<{ frame: number; at: number; text: string; time: string }> = ({ frame, at, text, time }) => (
  <div className="mr-msg user" style={rise(frame, at)}>
    <div className="mr-bubble">
      <span>{text}</span>
      <Time t={time} user />
    </div>
  </div>
);
const Status: React.FC<{ frame: number; at: number; text: string; sage?: boolean; until?: number }> = ({ frame, at, text, sage, until }) => {
  const op = until ? Math.min(fade(frame, at, 8), fade(frame, until, 8, 1, 0)) : fade(frame, at, 8);
  const pulse = 0.8 + 0.2 * Math.sin((frame - at) / 4);
  return (
    <div className={`mr-status ${sage ? 'sage' : ''}`} style={{ opacity: op, display: until && frame > until + 8 ? 'none' : undefined }}>
      <span className="dot" style={{ transform: `scale(${sage ? 1 : pulse})` }} />
      {text}
    </div>
  );
};
const Think: React.FC<{ frame: number; at: number; until: number }> = ({ frame, at, until }) => {
  const op = Math.min(fade(frame, at, 8), fade(frame, until, 6, 1, 0));
  if (frame > until + 6) return null;
  return (
    <div className="mr-think" style={{ opacity: op }}>
      <Spin frame={frame} />
      أفكّر…
    </div>
  );
};

const Dots: React.FC<{ n: number; on: number }> = ({ n, on }) => (
  <div className="mr-rail-dots">
    {Array.from({ length: n }, (_, i) => (
      <i key={i} className={i === on ? 'on' : i < on ? 'done' : ''} />
    ))}
  </div>
);

function Card1({ frame }: { frame: number }) {
  const ck = frame >= T.ck;
  const pop = interpolate(frame, [T.ck, T.ck + 8], [0.6, 1], { extrapolateLeft: 'clamp', extrapolateRight: 'clamp', easing: Easing.bezier(0.34, 1.45, 0.64, 1) });
  const btn = rise(frame, T.ck + 6, 12);
  return (
    <div className="mr-rail" style={rise(frame, T.card1, 18)}>
      <div className="mr-rail-head">تجديد صندوق بريد شخصي</div>
      <div className="mr-rail-body">
        <div className="mr-q">ملخص التجديد</div>
        <div className="mr-sum">
          {[
            ['صندوق البريد', '50500، دبي'],
            ['الحزمة', 'MyHome'],
            ['المدة', 'سنة واحدة'],
            ['الانتهاء الجديد', '19-08-2027'],
            ['رسوم التجديد', 'AED 695.00'],
          ].map(([k, v], i) => (
            <div className="mr-sum-row" key={i} style={rise(frame, T.card1 + 6 + i * 2, 12)}>
              <span>{k}</span>
              <b className={/\d/.test(v) && /[A-Z]/.test(v) ? 'ltr' : ''}>{v}</b>
            </div>
          ))}
        </div>
        <div className="mr-total" style={rise(frame, T.card1 + 18, 12)}>
          <span>الإجمالي</span>
          <span className="mr-amt">AED 695.00</span>
        </div>
        <div style={rise(frame, T.card1 + 24, 12)}>
          <div className="mr-pre">قبل الدفع</div>
          <div className="mr-tog">
            <span>تجديد هذا الصندوق تلقائياً كل سنة</span>
            <span className="mr-track"><span className="mr-thumb" style={{ display: 'block' }} /></span>
          </div>
          <div className="mr-ck">
            <span className={`mr-box ${ck ? 'on' : ''}`} style={{ transform: `scale(${ck ? pop : 1})` }}>{ck ? <Check size={12} /> : null}</span>
            <span>أوافق على <u>الشروط والأحكام</u></span>
          </div>
        </div>
        {frame >= T.ck + 6 ? (
          <div className="mr-btn" style={{ ...btn, transform: `${btn.transform} scale(${frame >= T.tap4 && frame < T.tap4 + 6 ? 0.97 : 1})` }}>
            متابعة إلى الدفع
          </div>
        ) : null}
      </div>
      <Dots n={2} on={0} />
    </div>
  );
}

function Card2({ frame }: { frame: number }) {
  const trackW = 345 - 24 - 28; // card width minus body margins and padding
  const max = trackW - 49 - 4;
  const nudge = frame < T.slide ? Math.max(0, Math.sin(((frame - T.card2) / 30) * Math.PI * 2 - 1.2)) * 9 : 0;
  const x = interpolate(frame, [T.slide, T.slide + 22], [0, max], { extrapolateLeft: 'clamp', extrapolateRight: 'clamp', easing: out });
  const busy = frame >= T.proc && frame < T.paid;
  const done = frame >= T.paid;
  const fill = done || busy ? max + 49 + 4 : x + 49 + 4;
  const hint = done ? 'تم الدفع ✓' : busy ? 'قيد المعالجة…' : 'اسحب للدفع';
  return (
    <div className="mr-rail" style={rise(frame, T.card2, 18)}>
      <div className="mr-rail-head">تجديد صندوق بريد شخصي</div>
      <div className="mr-rail-body">
        <div className="mr-payhead" style={rise(frame, T.card2 + 6, 12)}>
          <span className="mr-lock"><Lock /></span>
          <span>ادفع ببطاقة</span>
        </div>
        <div className="mr-amt" style={{ ...rise(frame, T.card2 + 10, 12), textAlign: 'right', alignSelf: 'flex-end' }}>AED 695.00</div>
        <div style={rise(frame, T.card2 + 14, 12)}>
          <div className="mr-slide">
            <span className="fill" style={{ width: fill, background: done ? '#5e7a68' : '#728a7b' }} />
            <span className="lbl">{done ? 'تم الدفع' : 'دفع آمن'}</span>
            <span className="mr-knob" style={{ transform: `translateX(${-((done || busy ? max : x) + nudge)}px)`, background: done || busy ? '#5e7a68' : '#728a7b' }}>
              {done ? <Check size={18} /> : busy ? <Spin frame={frame} /> : (
                <svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ transform: 'scaleX(-1)' }}><path d="M6 3l5 5-5 5" /></svg>
              )}
            </span>
          </div>
          <div className="mr-hint" style={{ marginTop: 8 }}>{hint}</div>
        </div>
      </div>
      <Dots n={2} on={1} />
    </div>
  );
}

/* ----- the thread: measured, so it scrolls smoothly as it grows ----- */
const BLOCKS: Block[] = [
  { at: T.home, node: () => <div className="mr-day">اليوم</div> },
  {
    at: T.greet,
    node: (f) => (
      <MiraBubble frame={f} at={T.greet} time="8:27 PM" text="مرحباً، أنا ميره، مساعدة بريد الإمارات. أستطيع استئجار صندوق بريد أو تجديده، أو إدارة صندوقك، أو الإجابة عن سؤالك.">
        {f >= T.rows1 ? (
          <Choices frame={f} at={T.rows1} labels={['استئجار صندوق بريد جديد', 'تجديد صندوق بريدي', 'إدارة صندوق بريدي', 'طرح سؤال']} pickAt={T.tap1} picked={1} />
        ) : null}
      </MiraBubble>
    ),
  },
  { at: T.user1, node: (f) => <UserBubble frame={f} at={T.user1} text="تجديد صندوق بريدي" time="8:27 PM" /> },
  { at: T.status1, node: (f) => <Status frame={f} at={T.status1} text="تم الاتصال ببريد الإمارات" /> },
  { at: T.think1, node: (f) => <Think frame={f} at={T.think1} until={T.mira2 - 4} /> },
  {
    at: T.mira2,
    node: (f) => (
      <MiraBubble frame={f} at={T.mira2} time="8:27 PM" text="أهلاً أحمد. لديك صندوقان على حسابك. أيّهما تودّ تجديده؟">
        <Choices
          frame={f}
          at={T.mira2 + 8}
          labels={['صندوق 50500 · دبي', 'صندوق 33417 · أبوظبي']}
          subs={['حزمة MyHome · ينتهي في 19-08-2026', 'حزمة MyBox · ينتهي في 03-02-2026']}
          pickAt={T.tap2}
          picked={0}
        />
      </MiraBubble>
    ),
  },
  { at: T.user2, node: (f) => <UserBubble frame={f} at={T.user2} text="صندوق 50500 · دبي" time="8:28 PM" /> },
  { at: T.status2, node: (f) => <Status frame={f} at={T.status2} text="جارٍ البحث عن صندوقك…" until={T.mira3 - 6} /> },
  {
    at: T.mira3,
    node: (f) => (
      <MiraBubble frame={f} at={T.mira3} time="8:28 PM" text="للتأكيد: تجديد الصندوق 50500 في دبي (حزمة MyHome) لسنة إضافية؟">
        <Choices frame={f} at={T.mira3 + 8} labels={['نعم، جدّد لسنة إضافية', 'لا، شيء آخر']} pickAt={T.tap3} picked={0} />
      </MiraBubble>
    ),
  },
  { at: T.user3, node: (f) => <UserBubble frame={f} at={T.user3} text="نعم، جدّد لسنة إضافية" time="8:28 PM" /> },
  { at: T.status3, node: (f) => <Status frame={f} at={T.status3} text="جارٍ تجهيز التجديد…" until={T.card1 - 6} /> },
  { at: T.card1, node: (f) => <Card1 frame={f} /> },
  { at: T.user4, node: (f) => <UserBubble frame={f} at={T.user4} text="متابعة إلى الدفع" time="8:29 PM" /> },
  { at: T.status4, node: (f) => <Status frame={f} at={T.status4} text="جارٍ إنشاء رابط الدفع الآمن…" until={T.card2 - 6} /> },
  { at: T.card2, node: (f) => <Card2 frame={f} /> },
  { at: T.badge, node: (f) => <Status frame={f} at={T.badge} text="تم استلام الدفع" sage /> },
  {
    at: T.mira4,
    node: (f) => (
      <MiraBubble
        frame={f}
        at={T.mira4}
        time="8:29 PM"
        text={
          <>
            تم! جُدّد صندوقك 50500 حتى <b className="ltr">19-08-2027</b>. رقم المرجع <b className="ltr">SIM36542313</b>، وسيصلك الإيصال بالبريد الإلكتروني.
          </>
        }
      >
        {f >= T.rows5 ? <Choices frame={f} at={T.rows5} labels={['ذكّرني قبل انتهاء الصلاحية', 'لا، شكراً']} pickAt={T.tap5} picked={0} /> : null}
      </MiraBubble>
    ),
  },
];

function Thread({ frame }: { frame: number }) {
  const refs = useRef<(HTMLDivElement | null)[]>([]);
  const [heights, setHeights] = useState<number[]>([]);
  useLayoutEffect(() => {
    const next = refs.current.map((el) => (el ? el.getBoundingClientRect().height / S : 0));
    if (next.length !== heights.length || next.some((h, i) => Math.abs(h - (heights[i] ?? -1)) > 0.5)) setHeights(next);
  });
  const visible = BLOCKS.filter((b) => frame >= b.at);
  const GAP = 10;
  const viewport = H - 118 - 92 - 14 - 10;
  // the column's height once the first i blocks are in
  const heightAfter = (i: number) => {
    let h = 0;
    for (let k = 0; k < i; k++) h += (heights[k] ?? 0) + (k ? GAP : 0);
    return h;
  };
  const n = visible.length;
  const prevTarget = Math.max(0, heightAfter(n - 1) - viewport);
  const target = Math.max(0, heightAfter(n) - viewport);
  const lastAt = n ? visible[n - 1].at : 0;
  // the newest block may keep growing (rows arrive after the bubble); follow it
  const offset = interpolate(frame, [lastAt, lastAt + 20], [prevTarget, target], { extrapolateLeft: 'clamp', extrapolateRight: 'clamp', easing: ease });
  return (
    <div className="mr-thread-clip">
      <div className="mr-thread" style={{ transform: `translateY(${-offset}px)` }}>
        {visible.map((b, i) => (
          <div key={i} ref={(el) => { refs.current[i] = el; }}>
            {b.node(frame)}
          </div>
        ))}
      </div>
    </div>
  );
}

/* ----- the finger ----- */
function Tap({ frame, at, x, y }: { frame: number; at: number; x: number; y: number }) {
  if (frame < at - 10 || frame > at + 14) return null;
  const s = interpolate(frame, [at - 10, at, at + 6, at + 14], [1.3, 0.85, 1, 1.15], { extrapolateLeft: 'clamp', extrapolateRight: 'clamp', easing: ease });
  const o = interpolate(frame, [at - 10, at - 4, at + 6, at + 14], [0, 0.95, 0.9, 0], { extrapolateLeft: 'clamp', extrapolateRight: 'clamp' });
  return <div className="mr-tap" style={{ left: x - 22, top: y - 22, transform: `scale(${s})`, opacity: o }} />;
}

/* ----- the phone ----- */
function Phone({ frame }: { frame: number }) {
  const journey = frame >= T.journey;
  const sw = fade(frame, T.journey, 12);
  return (
    <div className="mr" style={{ ['--falcon' as string]: `url(${staticFile('mira/mira-icon.svg')})` }}>
      <div className="mr-sb">
        <span>9:41</span>
        <span style={{ display: 'flex', gap: 5, alignItems: 'center' }}>
          <svg width="16" height="11" viewBox="0 0 16 11" fill="currentColor"><rect x="0" y="7" width="3" height="4" rx="0.5" /><rect x="4.5" y="5" width="3" height="6" rx="0.5" /><rect x="9" y="2.5" width="3" height="8.5" rx="0.5" /><rect x="13.5" y="0" width="2.5" height="11" rx="0.5" /></svg>
          <svg width="25" height="12" viewBox="0 0 25 12" fill="none" stroke="currentColor"><rect x="0.5" y="0.5" width="21" height="11" rx="3" /><rect x="2" y="2" width="18" height="8" rx="2" fill="currentColor" stroke="none" /><path d="M23 4v4" strokeWidth="1.5" /></svg>
        </span>
      </div>
      <div className="mr-hd">
        <div className="mr-disc mr-menu"><Menu /></div>
        <div className="mr-brand">
          {journey ? (
            <>
              <h1 className="mr-title" style={{ opacity: sw, transform: `translateY(${(1 - sw) * 6}px)` }}>تجديد صندوق بريد شخصي</h1>
              <Img className="mr-entity" src={staticFile('mira/entity-epg.svg')} style={{ opacity: sw }} />
            </>
          ) : (
            <Img className="mr-lockup" src={staticFile('mira/mira-lockup.svg')} style={{ opacity: 1 - fade(frame, T.journey - 8, 8) }} />
          )}
        </div>
        <div className="mr-disc dark mr-actions">
          <Person />
          <svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><path d="M2.5 4.5L6 8l3.5-3.5" /></svg>
        </div>
      </div>
      <Thread frame={frame} />
      <div className="mr-comp">
        <span className="mr-pearl" style={{ transform: `scale(${1 + 0.03 * Math.sin(frame / 10)})` }} />
        <span className="ph">اسأل ميره</span>
        <span className="plus">
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round"><path d="M12 5v14M5 12h14" /></svg>
        </span>
      </div>
      <div className="mr-home" />
      {/* taps: rows sit at roughly these points once the thread has settled */}
      <Tap frame={frame} at={T.tap1} x={200} y={330} />
      <Tap frame={frame} at={T.tap2} x={200} y={520} />
      <Tap frame={frame} at={T.tap3} x={200} y={520} />
      <Tap frame={frame} at={T.tap4} x={200} y={560} />
      <Tap frame={frame} at={T.tap5} x={200} y={520} />
    </div>
  );
}

function Intro({ frame }: { frame: number }) {
  const o = Math.min(fade(frame, 0, 18), fade(frame, T.home - 14, 14, 1, 0));
  const s = interpolate(frame, [0, 40], [0.92, 1], { extrapolateLeft: 'clamp', extrapolateRight: 'clamp', easing: out });
  if (frame > T.home) return null;
  return (
    <div className="mr-card" style={{ opacity: o }}>
      <Img className="big" src={staticFile('mira/mira-lockup.svg')} style={{ transform: `scale(${s})` }} />
      <p style={rise(frame, 14, 18)}>مساعدة بريد الإمارات الذكية</p>
    </div>
  );
}

function Outro({ frame }: { frame: number }) {
  if (frame < T.outro - 14) return null;
  const o = fade(frame, T.outro - 14, 18);
  return (
    <div className="mr-card" style={{ opacity: o, background: 'linear-gradient(152deg, #c9d5de 0%, #f9f8f5 46%, #f9f8f5 100%)' }}>
      <Img className="big" src={staticFile('mira/mira-lockup.svg')} style={rise(frame, T.outro - 8, 20)} />
      <h1 style={rise(frame, T.outro, 18)}>خدماتك الحكومية، في محادثة</h1>
      <p style={rise(frame, T.outro + 6, 18)}>ميره تنجز خدمات بريد الإمارات خطوة بخطوة: من الاختيار إلى الدفع، في دقيقة واحدة.</p>
      <div className="url" style={rise(frame, T.outro + 12, 18)}>agent.7x.ae/mira</div>
      <Img src={staticFile('mira/entity-epg.svg')} style={{ height: 22, marginTop: 10, ...rise(frame, T.outro + 18, 18) }} />
    </div>
  );
}

export const MiraReelAr: React.FC = () => {
  useFonts();
  const frame = useCurrentFrame();
  const { durationInFrames } = useVideoConfig();
  // The phone scene itself breathes: it settles from a touch of scale on
  // the way in, and holds still afterwards.
  const scene = interpolate(frame, [T.home - 14, T.home + 20], [0.97, 1], { extrapolateLeft: 'clamp', extrapolateRight: 'clamp', easing: out });
  const vol = Math.min(fade(frame, 0, 30, 0, 0.5), fade(frame, durationInFrames - 60, 60, 0.5, 0));
  return (
    <AbsoluteFill style={{ background: '#f9f8f5' }}>
      <Audio src={staticFile('bed.mp3')} volume={vol} loop />
      <div style={{ position: 'absolute', left: 0, top: 0, width: W, height: H, transform: `scale(${S * scene})`, transformOrigin: '0 0' }}>
        <div style={{ position: 'absolute', inset: 0, transform: `translate(${((1 - scene) * W) / 2}px, ${((1 - scene) * H) / 2}px)` }}>
          <Phone frame={frame} />
          <Intro frame={frame} />
          <Outro frame={frame} />
        </div>
      </div>
    </AbsoluteFill>
  );
};

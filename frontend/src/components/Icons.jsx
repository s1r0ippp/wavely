// Набор SVG-иконок. Размер и цвет задаются классами (h-5 w-5, text-white).
const Svg = ({ fill = false, strokeWidth = 1.8, children, ...p }) => (
  <svg
    viewBox="0 0 24 24"
    width="1em"
    height="1em"
    fill={fill ? 'currentColor' : 'none'}
    stroke={fill ? 'none' : 'currentColor'}
    strokeWidth={strokeWidth}
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
    {...p}
  >
    {children}
  </svg>
);

export const IconLogo = (p) => (
  <Svg fill {...p}>
    <rect x="3" y="9" width="3" height="6" rx="1.5" />
    <rect x="8" y="4" width="3" height="16" rx="1.5" />
    <rect x="13" y="7" width="3" height="10" rx="1.5" />
    <rect x="18" y="10" width="3" height="4" rx="1.5" />
  </Svg>
);

export const IconHome = (p) => (
  <Svg {...p}><path d="M3 10.5 12 3l9 7.5V20a1 1 0 0 1-1 1h-5v-6H9v6H4a1 1 0 0 1-1-1z" /></Svg>
);
export const IconSearch = (p) => (
  <Svg {...p}><circle cx="11" cy="11" r="7" /><path d="m20.5 20.5-4.2-4.2" /></Svg>
);
export const IconMiniPlayer = (p) => (
  <Svg {...p}><rect x="3" y="4" width="18" height="16" rx="2" /><rect x="11" y="12" width="8" height="5" rx="1" /></Svg>
);
export const IconLibrary = (p) => (
  <Svg {...p}><path d="M6 3h12a1 1 0 0 1 1 1v17l-7-4-7 4V4a1 1 0 0 1 1-1z" /></Svg>
);
export const IconStats = (p) => (
  <Svg {...p}>
    <path d="M4 20h16" />
    <rect x="5" y="12" width="3" height="8" rx="1" />
    <rect x="10.5" y="4" width="3" height="16" rx="1" />
    <rect x="16" y="8" width="3" height="12" rx="1" />
  </Svg>
);
export const IconSettings = (p) => (
  <Svg {...p}>
    <path d="M4 6h9M19 6h1M4 12h3M13 12h7M4 18h11M19 18h1" />
    <circle cx="16" cy="6" r="2" /><circle cx="10" cy="12" r="2" /><circle cx="17" cy="18" r="2" />
  </Svg>
);

export const IconPlay = (p) => (<Svg fill {...p}><path d="M8 5.5v13a1 1 0 0 0 1.5.86l10.5-6.5a1 1 0 0 0 0-1.72L9.5 4.64A1 1 0 0 0 8 5.5z" /></Svg>);
export const IconPause = (p) => (<Svg fill {...p}><rect x="6.5" y="5" width="4" height="14" rx="1.2" /><rect x="13.5" y="5" width="4" height="14" rx="1.2" /></Svg>);
export const IconPrev = (p) => (<Svg fill {...p}><rect x="5" y="5" width="2.4" height="14" rx="1.2" /><path d="M19 6.2v11.6a.8.8 0 0 1-1.25.66L9.4 12.66a.8.8 0 0 1 0-1.32l8.35-5.8A.8.8 0 0 1 19 6.2z" /></Svg>);
export const IconNext = (p) => (<Svg fill {...p}><rect x="16.6" y="5" width="2.4" height="14" rx="1.2" /><path d="M5 6.2v11.6a.8.8 0 0 0 1.25.66l8.35-5.8a.8.8 0 0 0 0-1.32L6.25 5.54A.8.8 0 0 0 5 6.2z" /></Svg>);

export const IconShuffle = (p) => (
  <Svg {...p}><path d="M16 3h5v5M4 20 21 3M21 16v5h-5M15 15l6 6M4 4l5 5" /></Svg>
);
export const IconRepeat = (p) => (
  <Svg {...p}><path d="m17 2 4 4-4 4M3 11v-1a4 4 0 0 1 4-4h14M7 22l-4-4 4-4M21 13v1a4 4 0 0 1-4 4H3" /></Svg>
);
export const IconHeart = ({ filled = false, ...p }) => (
  <Svg fill={filled} {...p}>
    <path d="M12 20.5s-7.5-4.6-9.6-9.4A5.4 5.4 0 0 1 12 6.2a5.4 5.4 0 0 1 9.6 4.9C19.5 15.9 12 20.5 12 20.5z" stroke={filled ? 'none' : 'currentColor'} />
  </Svg>
);
export const IconMore = (p) => (
  <Svg fill {...p}><circle cx="12" cy="5" r="1.7" /><circle cx="12" cy="12" r="1.7" /><circle cx="12" cy="19" r="1.7" /></Svg>
);
export const IconLyrics = (p) => (
  <Svg {...p}><path d="M4 6h16M4 12h9M4 18h14" /></Svg>
);
export const IconVolume = (p) => (
  <Svg {...p}><path d="M11 5 6.5 9H3v6h3.5L11 19z" /><path d="M15.5 8.5a5 5 0 0 1 0 7M18.5 5.5a9 9 0 0 1 0 13" /></Svg>
);
export const IconVolumeOff = (p) => (
  <Svg {...p}><path d="M11 5 6.5 9H3v6h3.5L11 19z" /><path d="m16 9 5 6M21 9l-5 6" /></Svg>
);
export const IconPlus = (p) => (<Svg {...p}><path d="M12 5v14M5 12h14" /></Svg>);
export const IconLink = (p) => (
  <Svg {...p}><path d="M10 14a4.5 4.5 0 0 0 6.4 0l3-3a4.5 4.5 0 0 0-6.4-6.4l-1 1" /><path d="M14 10a4.5 4.5 0 0 0-6.4 0l-3 3a4.5 4.5 0 0 0 6.4 6.4l1-1" /></Svg>
);
export const IconCheck = (p) => (<Svg strokeWidth={2.4} {...p}><path d="m5 12.5 4.5 4.5L19 7.5" /></Svg>);
export const IconChevronDown = (p) => (<Svg {...p}><path d="m6 9 6 6 6-6" /></Svg>);
export const IconArrowLeft = (p) => (<Svg {...p}><path d="M20 12H4M10 6l-6 6 6 6" /></Svg>);
export const IconNote = (p) => (
  <Svg {...p}><path d="M9 18V5l12-2v13" /><circle cx="6" cy="18" r="3" /><circle cx="18" cy="16" r="3" /></Svg>
);
export const IconMoon = (p) => (<Svg {...p}><path d="M20.5 13.2A8.5 8.5 0 1 1 10.8 3.5a6.8 6.8 0 0 0 9.7 9.7z" /></Svg>);
export const IconSpeed = (p) => (
  <Svg {...p}><path d="M20.5 18a9 9 0 1 0-17 0" /><path d="M12 14.5 16 9l-4 5.5z" /><circle cx="12" cy="16" r="1.6" /></Svg>
);
export const IconSpinner = (p) => (<Svg strokeWidth={2.2} {...p}><path d="M21 12a9 9 0 1 1-6.2-8.55" /></Svg>);

export const IconMinimize = (p) => (<Svg strokeWidth={1.6} {...p}><path d="M6 12h12" /></Svg>);
export const IconMaximize = (p) => (<Svg strokeWidth={1.6} {...p}><rect x="6" y="6" width="12" height="12" rx="1.5" /></Svg>);
export const IconClose = (p) => (<Svg strokeWidth={1.6} {...p}><path d="m6.5 6.5 11 11M17.5 6.5l-11 11" /></Svg>);

export const IconTrash = (p) => (
  <Svg {...p}><path d="M3.5 6h17M9 6V4h6v2M6 6l1 14h10l1-14M10 10.5v6M14 10.5v6" /></Svg>
);
export const IconEdit = (p) => (
  <Svg {...p}><path d="M12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z" /></Svg>
);
export const IconRefresh = (p) => (
  <Svg {...p}><path d="M21 12a9 9 0 1 1-3-6.7L21 8M21 3v5h-5" /></Svg>
);

export const IconUser = (p) => (
  <Svg {...p}><circle cx="12" cy="8" r="3.6" /><path d="M4.5 20a7.5 7.5 0 0 1 15 0" /></Svg>
);
export const IconClock = (p) => (
  <Svg {...p}><circle cx="12" cy="12" r="8.5" /><path d="M12 7.5V12l3 2" /></Svg>
);
export const IconQueue = (p) => (
  <Svg {...p}><path d="M4 6h11M4 12h11M4 18h7" /><circle cx="18" cy="15" r="2.5" /><path d="M20.5 15V8l-3 1" /></Svg>
);
export const IconDownload = (p) => (
  <Svg {...p}><path d="M12 3.5v11M7.5 10l4.5 4.5 4.5-4.5" /><path d="M4.5 19.5h15" /></Svg>
);
export const IconPalette = (p) => (
  <Svg {...p}>
    <path d="M12 3.5a8.5 8.5 0 0 0 0 17c1.4 0 2-.9 2-1.8 0-1-.7-1.5-.7-2.3 0-.8.7-1.4 1.7-1.4h1.5a4 4 0 0 0 4-4A8.3 8.3 0 0 0 12 3.5z" />
    <circle cx="8" cy="10" r="1.1" /><circle cx="12" cy="7.6" r="1.1" /><circle cx="15.8" cy="10" r="1.1" />
  </Svg>
);
export const IconWave = (p) => (
  <Svg {...p}><path d="M3.5 12h2.2l1.8-4.5 2.5 9 2.4-6.2 2 3.7h6.1" /></Svg>
);
export const IconPlaylistAdd = (p) => (
  <Svg {...p}><path d="M4 6h12M4 12h8M4 18h8M17 14v6M14 17h6" /></Svg>
);

import React from 'react';

interface IconProps {
  size?: number;
  style?: React.CSSProperties;
}

export const MoriWordmark: React.FC<{ width?: number; height?: number }> = ({ width = 62, height = 22 }) => (
  <svg role="img" aria-label="Mori" width={width} height={height} viewBox="0 0 116.26 42.0" fill="currentColor">
    <path
      fillRule="evenodd"
      d="M104.01,2.00 C104.63,2.05 105.90,2.33 106.53,2.81 C107.16,3.30 107.69,4.11 107.78,4.90 C107.87,5.69 107.51,6.84 107.07,7.56 C106.64,8.28 105.87,9.00 105.16,9.22 C104.46,9.43 103.40,9.09 102.85,8.87 C102.30,8.65 102.10,8.23 101.87,7.87 C101.63,7.51 101.42,7.45 101.45,6.72 C101.47,5.98 101.77,4.18 101.99,3.47 C102.22,2.77 102.47,2.74 102.80,2.50 C103.14,2.25 103.39,1.95 104.01,2.00 Z M9.54,10.34 C9.92,10.20 10.31,10.34 10.71,10.49 C11.10,10.63 11.55,10.96 11.93,11.24 C12.30,11.53 12.71,11.85 12.96,12.19 C13.21,12.53 13.66,11.80 13.42,13.27 C13.18,14.73 11.81,19.49 11.54,20.98 C11.26,22.46 10.84,23.15 11.79,22.15 C12.74,21.15 16.00,16.48 17.22,14.98 C18.44,13.47 18.50,13.61 19.13,13.12 C19.75,12.63 20.22,12.19 20.99,12.01 C21.76,11.84 23.04,11.91 23.75,12.09 C24.47,12.28 24.90,12.73 25.30,13.12 C25.71,13.51 25.97,13.82 26.19,14.41 C26.41,15.01 26.71,15.45 26.65,16.70 C26.59,17.95 25.91,20.94 25.82,21.92 C25.73,22.89 25.07,23.70 26.10,22.56 C27.13,21.42 30.50,16.78 31.98,15.08 C33.47,13.39 34.10,12.98 35.03,12.38 C35.95,11.78 36.68,11.44 37.52,11.48 C38.37,11.51 39.43,12.08 40.08,12.60 C40.74,13.12 41.20,13.78 41.46,14.59 C41.73,15.40 42.30,14.40 41.69,17.46 C41.08,20.53 38.47,30.05 37.80,32.98 C37.12,35.91 37.55,34.58 37.65,35.05 C37.74,35.52 38.07,35.72 38.37,35.79 C38.68,35.85 38.99,35.73 39.47,35.45 C39.96,35.16 40.21,35.13 41.27,34.07 C42.32,33.02 44.86,30.24 45.82,29.12 C46.78,28.00 46.53,28.53 47.02,27.34 C47.51,26.15 48.17,23.48 48.77,21.97 C49.37,20.45 50.00,19.27 50.62,18.27 C51.24,17.27 51.33,17.03 52.48,15.97 C53.64,14.91 56.22,12.67 57.54,11.92 C58.87,11.17 59.53,11.41 60.44,11.47 C61.35,11.53 62.25,11.93 63.01,12.26 C63.76,12.60 64.35,12.87 64.97,13.47 C65.59,14.07 66.29,14.53 66.72,15.88 C67.16,17.22 67.30,20.51 67.58,21.55 C67.87,22.60 67.82,22.21 68.43,22.14 C69.05,22.06 70.38,21.60 71.28,21.09 C72.18,20.59 73.27,19.66 73.84,19.10 C74.40,18.54 74.20,18.94 74.66,17.75 C75.12,16.56 76.15,13.06 76.60,11.96 C77.06,10.86 76.93,11.25 77.38,11.16 C77.83,11.07 78.68,11.05 79.31,11.41 C79.93,11.78 80.79,12.73 81.14,13.34 C81.50,13.95 81.51,14.08 81.45,15.07 C81.39,16.07 80.11,19.43 80.78,19.30 C81.45,19.16 84.29,15.38 85.46,14.28 C86.64,13.18 86.92,13.09 87.82,12.68 C88.72,12.27 89.92,11.82 90.87,11.81 C91.82,11.80 92.87,12.22 93.54,12.64 C94.20,13.05 94.65,13.71 94.84,14.31 C95.03,14.90 94.86,15.80 94.70,16.18 C94.53,16.57 94.32,16.64 93.84,16.61 C93.35,16.58 92.33,16.09 91.78,16.01 C91.22,15.93 91.14,15.93 90.50,16.15 C89.87,16.38 88.72,16.88 87.95,17.36 C87.18,17.84 87.08,17.55 85.86,19.03 C84.63,20.52 81.96,23.92 80.61,26.27 C79.26,28.62 78.47,31.13 77.76,33.13 C77.06,35.13 76.72,37.23 76.37,38.27 C76.03,39.32 76.10,39.14 75.70,39.38 C75.30,39.62 74.62,39.87 73.99,39.70 C73.36,39.54 72.41,38.88 71.92,38.41 C71.43,37.94 71.23,37.38 71.06,36.90 C70.88,36.42 70.54,37.57 70.88,35.54 C71.22,33.51 72.75,26.69 73.12,24.73 C73.49,22.77 73.19,23.99 73.09,23.78 C73.00,23.56 73.55,23.11 72.55,23.46 C71.55,23.80 68.37,24.58 67.11,25.84 C65.84,27.10 65.67,29.55 64.97,31.03 C64.27,32.51 63.60,33.69 62.90,34.71 C62.21,35.73 61.55,36.46 60.78,37.14 C60.01,37.83 59.28,38.41 58.29,38.81 C57.30,39.21 56.01,39.60 54.84,39.54 C53.68,39.48 52.26,38.98 51.28,38.45 C50.30,37.93 49.63,37.39 48.96,36.41 C48.29,35.43 47.63,33.28 47.26,32.58 C46.89,31.88 47.49,31.48 46.74,32.21 C45.99,32.94 43.82,35.83 42.76,36.95 C41.70,38.08 41.27,38.44 40.40,38.95 C39.52,39.46 38.36,39.88 37.49,40.00 C36.63,40.12 35.83,39.91 35.19,39.68 C34.56,39.45 34.07,39.02 33.67,38.63 C33.26,38.24 33.03,37.89 32.77,37.35 C32.51,36.82 32.23,36.24 32.10,35.44 C31.98,34.64 31.89,33.91 32.02,32.55 C32.16,31.20 32.29,29.78 32.92,27.31 C33.55,24.85 35.39,19.49 35.81,17.76 C36.22,16.03 35.85,16.74 35.41,16.92 C34.97,17.11 34.08,17.81 33.17,18.85 C32.26,19.88 31.61,20.39 29.94,23.14 C28.26,25.89 24.42,33.15 23.12,35.34 C21.81,37.53 22.45,36.12 22.11,36.29 C21.78,36.45 21.69,36.56 21.11,36.31 C20.54,36.06 19.23,35.46 18.67,34.81 C18.12,34.15 17.34,35.20 17.78,32.35 C18.22,29.51 20.73,20.27 21.31,17.73 C21.89,15.18 21.36,17.24 21.26,17.09 C21.17,16.95 21.29,16.45 20.75,16.86 C20.21,17.26 19.02,18.29 18.02,19.54 C17.02,20.80 16.53,21.09 14.73,24.38 C12.94,27.67 8.67,36.68 7.24,39.28 C5.82,41.87 6.62,39.88 6.17,39.97 C5.73,40.06 5.08,39.98 4.57,39.80 C4.06,39.61 3.53,39.25 3.11,38.88 C2.69,38.50 2.24,38.33 2.05,37.56 C1.87,36.78 1.20,37.84 2.00,34.23 C2.80,30.62 5.78,19.72 6.85,15.90 C7.92,12.09 7.98,12.26 8.43,11.33 C8.87,10.41 9.16,10.49 9.54,10.34 Z M99.75,13.33 C100.12,13.12 100.47,13.19 100.94,13.36 C101.41,13.52 102.14,13.97 102.56,14.31 C102.98,14.65 103.25,15.00 103.46,15.40 C103.67,15.79 104.46,14.14 103.83,16.69 C103.20,19.24 100.42,27.90 99.68,30.68 C98.94,33.45 99.37,32.66 99.38,33.34 C99.39,34.02 99.34,34.52 99.73,34.77 C100.11,35.03 100.90,35.15 101.69,34.86 C102.48,34.58 103.43,33.94 104.46,33.08 C105.48,32.22 106.44,31.33 107.82,29.71 C109.21,28.09 111.76,24.49 112.75,23.34 C113.74,22.20 113.52,22.78 113.77,22.85 C114.03,22.91 114.39,23.15 114.26,23.73 C114.13,24.31 114.00,24.71 112.98,26.35 C111.96,27.98 109.67,31.65 108.11,33.56 C106.56,35.47 104.71,36.93 103.63,37.80 C102.55,38.67 102.30,38.56 101.63,38.77 C100.96,38.97 100.27,39.05 99.61,39.03 C98.95,39.00 98.32,38.89 97.68,38.61 C97.04,38.32 96.29,37.79 95.80,37.32 C95.31,36.85 95.02,36.38 94.74,35.80 C94.46,35.23 94.21,34.93 94.10,33.87 C93.98,32.81 93.68,31.65 94.07,29.43 C94.46,27.20 95.67,22.97 96.44,20.51 C97.21,18.04 98.13,15.82 98.68,14.62 C99.23,13.43 99.37,13.54 99.75,13.33 Z M61.96,14.89 C61.54,15.03 60.71,15.45 60.32,16.08 C59.92,16.71 59.61,17.89 59.59,18.68 C59.58,19.46 59.84,20.19 60.25,20.76 C60.67,21.33 61.60,21.85 62.08,22.10 C62.56,22.36 62.83,22.32 63.12,22.29 C63.40,22.26 63.63,22.43 63.80,21.93 C63.96,21.43 64.15,20.26 64.11,19.28 C64.07,18.31 63.75,16.77 63.54,16.09 C63.33,15.41 63.11,15.40 62.84,15.20 C62.58,15.00 62.38,14.74 61.96,14.89 Z M56.01,21.49 C55.38,21.18 55.57,21.44 55.17,22.22 C54.76,23.00 53.94,24.99 53.56,26.16 C53.18,27.33 53.01,28.14 52.88,29.24 C52.75,30.35 52.69,31.88 52.79,32.79 C52.88,33.70 53.15,34.24 53.44,34.70 C53.74,35.17 54.10,35.45 54.54,35.57 C54.98,35.69 55.52,35.64 56.08,35.42 C56.65,35.20 57.09,35.10 57.91,34.28 C58.73,33.45 60.23,31.78 61.01,30.44 C61.80,29.11 62.43,27.07 62.63,26.26 C62.82,25.45 62.79,25.94 62.17,25.58 C61.55,25.22 59.94,24.77 58.91,24.09 C57.88,23.41 56.63,21.80 56.01,21.49 Z"
    />
  </svg>
);

export const MessageTabIcon: React.FC<IconProps> = ({ size = 21 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <path d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z" />
  </svg>
);

export const ContactsTabIcon: React.FC<IconProps> = ({ size = 21 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2" />
    <circle cx="9" cy="7" r="4" />
    <path d="M23 21v-2a4 4 0 0 0-3-3.87" />
    <path d="M16 3.13a4 4 0 0 1 0 7.75" />
  </svg>
);

export const WorkbenchTabIcon: React.FC<IconProps> = ({ size = 21 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <rect x="3" y="4" width="18" height="12" rx="2" />
    <path d="M2 20h20" />
    <path d="M8 9l2 2-2 2M13 13h3" />
  </svg>
);

export const LaptopIcon: React.FC<IconProps> = ({ size = 21 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <rect x="3" y="4" width="18" height="12" rx="2" />
    <path d="M2 20h20" />
  </svg>
);

export const LockIcon: React.FC<IconProps> = ({ size = 18 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round">
    <rect x="4" y="11" width="16" height="10" rx="2" />
    <path d="M8 11V7a4 4 0 0 1 8 0v4" />
  </svg>
);

export const PlusIcon: React.FC<IconProps> = ({ size = 16 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.3" strokeLinecap="round">
    <path d="M12 5v14M5 12h14" />
  </svg>
);

export const SearchIcon: React.FC<IconProps> = ({ size = 15 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round">
    <circle cx="11" cy="11" r="7" />
    <path d="m20 20-3.5-3.5" />
  </svg>
);

export const CloseIcon: React.FC<IconProps> = ({ size = 15 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.3" strokeLinecap="round">
    <path d="M18 6 6 18M6 6l12 12" />
  </svg>
);

export const CheckIcon: React.FC<IconProps> = ({ size = 14 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round">
    <polyline points="20 6 9 17 4 12" />
  </svg>
);

export const RefreshIcon: React.FC<IconProps> = ({ size = 15 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round">
    <path d="M21 12a9 9 0 1 1-2.64-6.36L21 8" />
    <path d="M21 3v5h-5" />
  </svg>
);

export const TerminalPromptIcon: React.FC<IconProps> = ({ size = 13 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round">
    <polyline points="4 17 10 11 4 5" />
    <line x1="12" y1="19" x2="20" y2="19" />
  </svg>
);

export const FolderIcon: React.FC<IconProps> = ({ size = 15, style }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={style}>
    <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z" />
  </svg>
);

export const DocIcon: React.FC<IconProps> = ({ size = 15, style }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" style={style}>
    <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
    <path d="M14 2v6h6M8 13h8M8 17h5" />
  </svg>
);

export const ChevronUpIcon: React.FC<IconProps> = ({ size = 14 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.3" strokeLinecap="round">
    <path d="m18 15-6-6-6 6" />
  </svg>
);

export const ChevronDownIcon: React.FC<IconProps> = ({ size = 13, style }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" style={style}>
    <path d="m6 9 6 6 6-6" />
  </svg>
);

export const ChevronRightIcon: React.FC<IconProps> = ({ size = 13, style }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.3" strokeLinecap="round" style={style}>
    <path d="m9 18 6-6-6-6" />
  </svg>
);

export const PaperclipIcon: React.FC<IconProps> = ({ size = 18 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
    <path d="m21.44 11.05-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48" />
  </svg>
);

export const ImageIcon: React.FC<IconProps> = ({ size = 18 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
    <rect x="3" y="3" width="18" height="18" rx="3" />
    <circle cx="8.5" cy="8.5" r="1.5" />
    <path d="m21 15-5-5L5 21" />
  </svg>
);

export const AtIcon: React.FC<IconProps> = ({ size = 18 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
    <circle cx="12" cy="12" r="4" />
    <path d="M16 8v5a3 3 0 0 0 6 0v-1a10 10 0 1 0-3.92 7.94" />
  </svg>
);

export const ArrowUpIcon: React.FC<IconProps> = ({ size = 16 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round">
    <path d="M12 19V5M5 12l7-7 7 7" />
  </svg>
);

export const MoreIcon: React.FC<IconProps> = ({ size = 18 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor">
    <circle cx="5" cy="12" r="1.8" />
    <circle cx="12" cy="12" r="1.8" />
    <circle cx="19" cy="12" r="1.8" />
  </svg>
);

export const UserPlusIcon: React.FC<IconProps> = ({ size = 15 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
    <path d="M16 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2" />
    <circle cx="8.5" cy="7" r="4" />
    <line x1="20" y1="8" x2="20" y2="14" />
    <line x1="23" y1="11" x2="17" y2="11" />
  </svg>
);

export const InboxIcon: React.FC<IconProps> = ({ size = 13 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
    <polyline points="22 12 16 12 14 15 10 15 8 12 2 12" />
    <path d="M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z" />
  </svg>
);

export interface FeltAvatarPreset {
  id: string;
  label: string;
  src: string;
  accentColor: string;
  pastelBg: string;
}

export const TODO_INBOX_AVATAR = '/avatars/todo-inbox.webp';
export const MORI_ICON_SRC = '/mori-icon.svg';

export const FELT_AVATARS: FeltAvatarPreset[] = [
  { id: 'felt-01', label: '松绿圆镜', src: '/avatars/felt-01.webp', accentColor: '#24634E', pastelBg: '#C8E9D8' },
  { id: 'felt-02', label: '炭黑缝线', src: '/avatars/felt-02.webp', accentColor: '#252930', pastelBg: '#B6C6EC' },
  { id: 'felt-03', label: '暖橙小芽', src: '/avatars/felt-03.webp', accentColor: '#C97B1C', pastelBg: '#FCD097' },
  { id: 'felt-04', label: '奶油耳机', src: '/avatars/felt-04.webp', accentColor: '#5C6F82', pastelBg: '#A4B5C4' },
  { id: 'felt-05', label: '靛蓝饭团', src: '/avatars/felt-05.webp', accentColor: '#3E5194', pastelBg: '#C8E1F6' },
  { id: 'felt-06', label: '陶红贝雷', src: '/avatars/felt-06.webp', accentColor: '#B5553A', pastelBg: '#F0CAC6' },
  { id: 'felt-07', label: '鼠尾云朵', src: '/avatars/felt-07.webp', accentColor: '#6D886E', pastelBg: '#F7EBD5' },
  { id: 'felt-08', label: '雾蓝护目', src: '/avatars/felt-08.webp', accentColor: '#4E6B8A', pastelBg: '#C7D8C3' },
  { id: 'felt-09', label: '姜黄小领', src: '/avatars/felt-09.webp', accentColor: '#B98718', pastelBg: '#A6B6C2' },
  { id: 'felt-10', label: '梅紫晶块', src: '/avatars/felt-10.webp', accentColor: '#6E3B63', pastelBg: '#BAC4EA' },
  { id: 'felt-11', label: '宝蓝方镜', src: '/avatars/felt-11.webp', accentColor: '#1E52A8', pastelBg: '#C7E2F7' },
  { id: 'felt-12', label: '浅灰天线', src: '/avatars/felt-12.webp', accentColor: '#6A7682', pastelBg: '#FCCE96' },
];

export const ALL_FELT_SRCS = FELT_AVATARS.map((a) => a.src);

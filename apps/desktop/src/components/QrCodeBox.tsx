import React, { useEffect, useState } from 'react';
import QRCode from 'qrcode';
import { MORI_ICON_SRC } from '@/data/avatars';

interface QrCodeBoxProps {
  value: string;
  size?: number;
}

export const QrCodeBox: React.FC<QrCodeBoxProps> = ({ value, size = 196 }) => {
  const [svgMarkup, setSvgMarkup] = useState<string>('');

  useEffect(() => {
    let alive = true;
    QRCode.toString(value, {
      type: 'svg',
      margin: 0,
      errorCorrectionLevel: 'H',
      color: { dark: '#161A18', light: '#FFFFFF' },
    })
      .then((svg) => {
        if (alive) setSvgMarkup(svg);
      })
      .catch(() => {
        if (alive) setSvgMarkup('');
      });
    return () => {
      alive = false;
    };
  }, [value]);

  return (
    <div className="qr-box" style={{ width: size, height: size }}>
      <div
        style={{ width: '100%', height: '100%' }}
        dangerouslySetInnerHTML={{ __html: svgMarkup }}
      />
      <div className="qr-center-logo">
        <img src={MORI_ICON_SRC} alt="Mori" />
      </div>
    </div>
  );
};

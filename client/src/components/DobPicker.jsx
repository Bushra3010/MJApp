// Date of birth as Day / Month / Year dropdowns. The phone's own date picker can mix scripts
// (e.g. Marathi ०६/१२ with 2002) and is hard to scroll back 20+ years; these always show plain numbers.
import { useEffect, useState } from 'react';

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const pad = (n) => String(n).padStart(2, '0');

export default function DobPicker({ id, value, onChange, minAge = 18 }) {
  const [y0, m0, d0] = (value || '').split('-');
  const [d, setD] = useState(d0 ? String(Number(d0)) : '');
  const [m, setM] = useState(m0 ? String(Number(m0)) : '');
  const [y, setY] = useState(y0 || '');
  const maxYear = new Date().getFullYear() - minAge;
  const years = Array.from({ length: maxYear - 1925 + 1 }, (_, i) => maxYear - i);
  const days = new Date(Number(y) || 2000, Number(m) || 1, 0).getDate();

  useEffect(() => {
    if (d && m && y) {
      const dd = Math.min(Number(d), new Date(Number(y), Number(m), 0).getDate());
      onChange(`${y}-${pad(m)}-${pad(dd)}`);
    } else onChange('');
  }, [d, m, y]); // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <div className="dob" role="group" aria-labelledby={`${id}-label`}>
      <select id={id} className="input" value={d} onChange={(e) => setD(e.target.value)} required aria-label="Day">
        <option value="">Day</option>{Array.from({ length: days }, (_, i) => <option key={i} value={i + 1}>{i + 1}</option>)}
      </select>
      <select className="input" value={m} onChange={(e) => setM(e.target.value)} required aria-label="Month">
        <option value="">Month</option>{MONTHS.map((n, i) => <option key={n} value={i + 1}>{n}</option>)}
      </select>
      <select className="input" value={y} onChange={(e) => setY(e.target.value)} required aria-label="Year">
        <option value="">Year</option>{years.map((n) => <option key={n} value={n}>{n}</option>)}
      </select>
    </div>
  );
}

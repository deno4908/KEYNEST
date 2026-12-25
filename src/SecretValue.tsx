import './secret-value.css';

export function SecretValue({ visible, value, mask = '••••••••••••' }: { visible: boolean; value: string; mask?: string }) {
  // Replace plaintext immediately on hide; only the replacement mask animates.
  return <span key={visible ? 'revealed' : 'masked'} className={`secret-value ${visible ? 'is-revealed' : 'is-concealed'}`}>
    {visible ? value : mask}
  </span>;
}

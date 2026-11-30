export default function ToggleSwitch({ checked, onChange, label, disabled = false }) {
  return (
    <button type="button" role="switch" aria-checked={checked} aria-label={label}
      disabled={disabled} className="appearance-toggle" onClick={() => onChange(!checked)}>
      <span className="appearance-toggle-track" aria-hidden="true">
        <span className="appearance-toggle-thumb" />
      </span>
    </button>
  );
}

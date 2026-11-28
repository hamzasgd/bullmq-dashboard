import { LOOKS, setLook, storedLook, useLook } from '../utils/look';

// Three cards, one per look. Each card's preview always wears its own look,
// whatever the page is using, so the choice can be made before making it.
export default function LookPicker({ onChange }) {
    const look = useLook();
    // Until someone picks, the look follows the system's light or dark setting.
    const followingSystem = !storedLook();

    const choose = (option) => {
        if (option.id === look && !followingSystem) return;
        setLook(option.id);
        onChange?.(option);
    };

    return (
        <>
            <p className="text-sm" style={{ color: 'var(--text-tertiary)', marginBottom: '1rem' }}>
                Three ways to see the same queues. It changes at once and is saved in this browser only.
                {followingSystem && ' Nothing is chosen yet, so it follows your system: dark gets the control room, light gets the briefing.'}
            </p>
            <div className="look-picker" role="radiogroup" aria-label="Look">
                {LOOKS.map((option) => {
                    const inUse = look === option.id;
                    return (
                        <button
                            key={option.id}
                            type="button"
                            role="radio"
                            aria-checked={inUse}
                            className="look-option"
                            onClick={() => choose(option)}
                        >
                            <span className={`look-swatch look-swatch--${option.id}`} aria-hidden="true">
                                <b>{option.sample}</b>
                                <i /><i /><i />
                            </span>
                            <span className="look-name">{option.name}{inUse ? ' · in use' : ''}</span>
                            <span className="look-note">{option.note}</span>
                        </button>
                    );
                })}
            </div>
        </>
    );
}

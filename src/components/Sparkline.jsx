import { sparkPoints } from '../utils/board';

// A small line with no axis: the shape of the last hour. Takes the row's
// colour, so a row that needs attention draws its line in the signal colour.
export default function Sparkline({ values, label }) {
    const points = sparkPoints(values);
    if (!points) return <span aria-hidden="true" />;
    return (
        <svg className="sparkline" viewBox="0 0 100 18" preserveAspectRatio="none" role="img" aria-label={label}>
            <polyline points={points} />
        </svg>
    );
}

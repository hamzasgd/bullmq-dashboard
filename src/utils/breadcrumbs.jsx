import { createContext, useContext, useEffect, useState, useCallback } from 'react';

// Pages tell the breadcrumb what a URL segment should read as (a connection
// id -> its name). Labels are keyed by the segment value.
const BreadcrumbContext = createContext({ labels: {}, setLabel: () => {} });

export function BreadcrumbProvider({ children }) {
    const [labels, setLabels] = useState({});
    const setLabel = useCallback((segment, label) => {
        setLabels((prev) => (prev[segment] === label ? prev : { ...prev, [segment]: label }));
    }, []);
    return <BreadcrumbContext.Provider value={{ labels, setLabel }}>{children}</BreadcrumbContext.Provider>;
}

export function useBreadcrumbLabels() {
    return useContext(BreadcrumbContext).labels;
}

// useBreadcrumbLabel('10', 'Production')
export function useBreadcrumbLabel(segment, label) {
    const { setLabel } = useContext(BreadcrumbContext);
    useEffect(() => {
        if (segment && label) setLabel(String(segment), label);
    }, [segment, label, setLabel]);
}

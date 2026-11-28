import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './App';
import './styles/index.css';
import { applyLook } from './utils/look';

// public/look-boot.js already did this before the first paint; this covers a
// build served without it.
applyLook();

ReactDOM.createRoot(document.getElementById('root')).render(
    <React.StrictMode>
        <App />
    </React.StrictMode>
);

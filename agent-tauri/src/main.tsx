import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './App';
import Enroll from './Enroll';
import './styles.css';

// Block the browser context menu and reload shortcuts; this is an app window.
window.addEventListener('contextmenu', (e) => e.preventDefault());
window.addEventListener('keydown', (e) => {
  if (e.key === 'F5' || (e.ctrlKey && (e.key === 'r' || e.key === 'R'))) e.preventDefault();
});

const Root = window.location.hash === '#enroll' ? Enroll : App;

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <Root />
  </React.StrictMode>,
);

// Sets the look before the first paint so the page never flashes the wrong
// one. A separate file because the dashboard's content security policy does
// not allow inline scripts. Keep in step with src/utils/look.js.
(function () {
    var look = null;
    try {
        look = (JSON.parse(localStorage.getItem('appSettings') || '{}') || {}).look;
    } catch (e) {
        look = null;
    }
    if (look !== 'control' && look !== 'briefing' && look !== 'flow') {
        var light = window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches;
        look = light ? 'briefing' : 'control';
    }
    document.documentElement.setAttribute('data-look', look);
})();

// Ajoute automatiquement le bouton hamburger + le menu déroulant mobile
// à n'importe quelle page qui a une .navbar — un seul fichier à maintenir.
document.addEventListener('DOMContentLoaded', () => {
  document.querySelectorAll('.navbar').forEach(navbar => {
    const nav = navbar.querySelector('nav');
    if (!nav) return;

    const bouton = document.createElement('button');
    bouton.className = 'menu-mobile-toggle';
    bouton.setAttribute('aria-label', 'Ouvrir le menu');
    bouton.innerHTML = '<i class="fas fa-bars"></i>';
    bouton.addEventListener('click', () => nav.classList.toggle('menu-ouvert'));

    navbar.insertBefore(bouton, nav);
  });
});

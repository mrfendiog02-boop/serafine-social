/* Serafine Social · configuración
   Valores de Supabase → Project Settings → API Keys (proyecto serafine-social, EE. UU. Este).
   La clave publicable es pública por diseño: la seguridad la dan las reglas de supabase.sql.
   NUNCA pongas aquí la clave service_role. */
window.SERAFINE_CONFIG = {
  supabaseUrl: 'https://apkzpcxvsrdknlbflcdy.supabase.co',
  supabaseAnonKey: 'sb_publishable_fJMcSVtvPBIwLvS5uQX2lQ_JVel0oPK',
  // Correo de soporte que se muestra en Ajustes → Ayuda y seguridad (lo exigen la App Store y Google Play).
  support: 'cruxiardev@opaloinc.com',
  // Correo de pagos y facturación (se muestra en la membresía y es el de la cuenta de Stripe de OPALO. INC).
  billing: 'cruxiardev@opaloinc.com',
  // Notificaciones en el navegador: clave PÚBLICA VAPID (ver LEEME.md → Notificaciones push). Déjala vacía si no las usas.
  vapidPublicKey: 'BCJW9-X4EOqMgABDOzojKKhdvn273A8v_bhD-hIwrHpC6QmnDAdUq2nBijFgpf3z-1tJkzxZuwfy7lsP1UhvREo',
  // Membresía «Serafine Verificado»: precio que se muestra y enlace de pago de Stripe (Payment Link, empieza por https://buy.stripe.com/).
  // Mientras memberLink esté vacío, la app ofrece «Avísame cuando se abra».
  memberPrice: '7,99 $ al mes',
  memberLink: 'https://buy.stripe.com/test_6oU4gA8JGf8A3AAfl1frW00',
  // Países que aparecen al entrar con número (nombre, prefijo)
  phoneCountries: [['México','+52'],['Estados Unidos','+1'],['España','+34'],['Argentina','+54'],['Colombia','+57'],['Chile','+56'],['Perú','+51'],['Venezuela','+58'],['Ecuador','+593'],['Guatemala','+502'],['República Dominicana','+1'],['Uruguay','+598']]
};

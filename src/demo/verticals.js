/**
 * Verticales del chatbot demo. Contenido GENÉRICO e inventado: ningún nombre,
 * logo, catálogo, conocimiento ni contacto de los chatbots reales de otros
 * clientes (Samuelito, MerkCentro, Mishabella) se usa aquí. Solo se reutiliza la
 * lógica (menús, búsqueda, carrito, pedido, reserva, IA de preguntas).
 */

export const VERTICALS = {
  restaurant: {
    code: 'restaurant',
    name: 'Restaurante o local de comidas',
    emoji: '🍽️',
    itemWord: 'plato',
    itemsWord: 'platos',
    catalogWord: 'la carta',
    orderWord: 'pedido',
    greeting: (b) => `¡Hola! 👋 Bienvenido a *${b.businessName}*. Soy tu asistente virtual y estoy para ayudarte las 24 horas.`,
    menu: [
      { id: 'browse', title: '🍽️ Ver la carta' },
      { id: 'order', title: '🛵 Hacer un pedido' },
      { id: 'reserve', title: '📅 Reservar mesa' },
      { id: 'ask', title: '❓ Preguntar algo' },
      { id: 'human', title: '🙋 Hablar con una persona' },
    ],
    categories: ['Entradas', 'Platos fuertes', 'Bebidas', 'Postres'],
    items: [
      { id: 'r1', name: 'Empanadas de carne (x3)', price: 8000, category: 'Entradas', description: 'Con ají casero.' },
      { id: 'r2', name: 'Patacones con hogao', price: 12000, category: 'Entradas', description: 'Para compartir.' },
      { id: 'r3', name: 'Bandeja de la casa', price: 28000, category: 'Platos fuertes', description: 'Carne, chicharrón, arroz, fríjoles, huevo y maduro.' },
      { id: 'r4', name: 'Pechuga a la plancha', price: 24000, category: 'Platos fuertes', description: 'Con ensalada y papas.' },
      { id: 'r5', name: 'Pasta Alfredo con pollo', price: 26000, category: 'Platos fuertes', description: 'Salsa cremosa y parmesano.' },
      { id: 'r6', name: 'Hamburguesa artesanal', price: 22000, category: 'Platos fuertes', description: '150 g, queso, tocineta y papas.' },
      { id: 'r7', name: 'Limonada natural', price: 6000, category: 'Bebidas' },
      { id: 'r8', name: 'Jugo natural', price: 7000, category: 'Bebidas', description: 'Mora, mango, maracuyá o lulo.' },
      { id: 'r9', name: 'Gaseosa 350 ml', price: 4000, category: 'Bebidas' },
      { id: 'r10', name: 'Brownie con helado', price: 9000, category: 'Postres' },
      { id: 'r11', name: 'Flan de caramelo', price: 7000, category: 'Postres' },
    ],
    faq: [
      ['horario', (b) => `Nuestro horario es ${b.profile.hours || 'de lunes a domingo de 11:00 a. m. a 10:00 p. m.'}.`],
      ['direccion|dirección|donde quedan|dónde quedan|ubicacion|ubicación', (b) => `Estamos en ${b.profile.address || 'Calle 10 # 5-20, centro'}. ¡Te esperamos!`],
      ['domicilio|envio|envío', (b) => `Sí, hacemos domicilios 🛵. El envío cuesta $${(b.profile.deliveryFee ?? 3000).toLocaleString('es-CO')} y tarda entre 30 y 45 minutos.`],
      ['pago|pagar|nequi|tarjeta|efectivo', (b) => `Recibimos ${(b.profile.paymentMethods ?? ['Efectivo', 'Nequi', 'Tarjeta']).join(', ')}.`],
    ],
  },
  store: {
    code: 'store',
    name: 'Tienda, supermercado o almacén',
    emoji: '🛒',
    itemWord: 'producto',
    itemsWord: 'productos',
    catalogWord: 'los productos',
    orderWord: 'pedido',
    greeting: (b) => `¡Hola! 👋 Bienvenido a *${b.businessName}*. Dime qué necesitas y te lo llevamos a la puerta.`,
    menu: [
      { id: 'search', title: '🔎 Buscar un producto' },
      { id: 'browse', title: '📦 Ver categorías' },
      { id: 'cart', title: '🧾 Mi carrito' },
      { id: 'ask', title: '❓ Preguntar algo' },
      { id: 'human', title: '🙋 Hablar con una persona' },
    ],
    categories: ['Despensa', 'Bebidas', 'Aseo', 'Snacks'],
    items: [
      { id: 's1', name: 'Arroz 500 g', price: 3200, category: 'Despensa' },
      { id: 's2', name: 'Aceite 900 ml', price: 12500, category: 'Despensa' },
      { id: 's3', name: 'Azúcar 1 kg', price: 4800, category: 'Despensa' },
      { id: 's4', name: 'Café molido 250 g', price: 11000, category: 'Despensa' },
      { id: 's5', name: 'Huevos x12', price: 9500, category: 'Despensa' },
      { id: 's6', name: 'Gaseosa 1.5 L', price: 5500, category: 'Bebidas' },
      { id: 's7', name: 'Agua 600 ml', price: 2000, category: 'Bebidas' },
      { id: 's8', name: 'Leche entera 1 L', price: 4200, category: 'Bebidas' },
      { id: 's9', name: 'Jabón de baño', price: 3500, category: 'Aseo' },
      { id: 's10', name: 'Papel higiénico x4', price: 9900, category: 'Aseo' },
      { id: 's11', name: 'Detergente 1 kg', price: 8900, category: 'Aseo' },
      { id: 's12', name: 'Papas fritas 100 g', price: 2500, category: 'Snacks' },
      { id: 's13', name: 'Galletas de chocolate', price: 3000, category: 'Snacks' },
    ],
    faq: [
      ['horario', (b) => `Atendemos ${b.profile.hours || 'todos los días de 7:00 a. m. a 10:00 p. m.'}.`],
      ['direccion|dirección|donde quedan|dónde quedan|ubicacion|ubicación', (b) => `Estamos en ${b.profile.address || 'Carrera 8 # 12-34'}.`],
      ['domicilio|envio|envío', (b) => `Hacemos domicilios 🛵 en menos de 40 minutos. Envío: $${(b.profile.deliveryFee ?? 2500).toLocaleString('es-CO')}; gratis en compras desde $50.000.`],
      ['pago|pagar|nequi|tarjeta|efectivo', (b) => `Puedes pagar con ${(b.profile.paymentMethods ?? ['Efectivo', 'Nequi', 'Tarjeta']).join(', ')}.`],
    ],
  },
  ecommerce: {
    code: 'ecommerce',
    name: 'Tienda online, e-commerce o marketplace',
    emoji: '🛍️',
    itemWord: 'producto',
    itemsWord: 'productos',
    catalogWord: 'el catálogo',
    orderWord: 'compra',
    greeting: (b) => `¡Hola! ✨ Soy la asesora virtual de *${b.businessName}*. Te ayudo a elegir, resolver dudas de tallas y envíos, y a comprar sin salir de WhatsApp.`,
    menu: [
      { id: 'browse', title: '🛍️ Ver catálogo' },
      { id: 'search', title: '🔎 Buscar un producto' },
      { id: 'cart', title: '🧾 Mi carrito' },
      { id: 'track', title: '📦 Estado de mi pedido' },
      { id: 'ask', title: '❓ Preguntar algo' },
      { id: 'human', title: '🙋 Hablar con una persona' },
    ],
    categories: ['Camisetas', 'Jeans', 'Tenis', 'Accesorios'],
    items: [
      { id: 'e1', name: 'Camiseta básica algodón', price: 49900, category: 'Camisetas', description: 'Tallas S a XL · blanco, negro, verde.' },
      { id: 'e2', name: 'Camiseta oversize estampada', price: 69900, category: 'Camisetas', description: 'Tallas S a XL.' },
      { id: 'e3', name: 'Jean clásico azul', price: 119900, category: 'Jeans', description: 'Tallas 28 a 36.' },
      { id: 'e4', name: 'Jean negro skinny', price: 129900, category: 'Jeans', description: 'Tallas 26 a 34.' },
      { id: 'e5', name: 'Tenis urbanos blancos', price: 159900, category: 'Tenis', description: 'Tallas 35 a 43.' },
      { id: 'e6', name: 'Tenis deportivos', price: 189900, category: 'Tenis', description: 'Tallas 36 a 44.' },
      { id: 'e7', name: 'Gorra bordada', price: 39900, category: 'Accesorios' },
      { id: 'e8', name: 'Bolso tote', price: 89900, category: 'Accesorios' },
    ],
    faq: [
      ['envio|envío|cuanto tarda|cuánto tarda|llega', (b) => `Enviamos a toda Colombia 📦. Costo: $${(b.profile.deliveryFee ?? 12000).toLocaleString('es-CO')} (gratis desde $200.000). Tarda 2 a 5 días hábiles.`],
      ['cambio|devolucion|devolución|garantia|garantía', () => 'Tienes 30 días para cambios por talla o defecto. Escríbenos con tu número de pedido y te explicamos el paso a paso.'],
      ['pago|pagar|nequi|tarjeta|pse|contraentrega', (b) => `Aceptamos ${(b.profile.paymentMethods ?? ['Tarjeta', 'PSE', 'Nequi', 'Contraentrega']).join(', ')}.`],
      ['talla', () => 'Nuestra guía de tallas: S (talla 8-10), M (12-14), L (16), XL (18). Si estás entre dos, te recomendamos la mayor.'],
    ],
  },
};

export const VERTICAL_CODES = Object.keys(VERTICALS);

/** Perfil inicial (editable por el dueño) para un vertical. */
export function defaultProfile(vertical, { businessName, city } = {}) {
  const v = VERTICALS[vertical] ?? VERTICALS.restaurant;
  return {
    description: '',
    address: city ? `Centro, ${city}` : '',
    hours: '',
    paymentMethods: vertical === 'ecommerce' ? ['Tarjeta', 'PSE', 'Nequi', 'Contraentrega'] : ['Efectivo', 'Nequi', 'Tarjeta'],
    deliveryFee: vertical === 'ecommerce' ? 12000 : vertical === 'store' ? 2500 : 3000,
    tone: 'Cercano y amable',
    categories: [...v.categories],
    items: v.items.map((i) => ({ ...i })),
    businessName,
  };
}

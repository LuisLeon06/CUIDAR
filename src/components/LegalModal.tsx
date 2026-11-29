import React, { useState } from 'react';
import { X } from 'lucide-react';

const PRIVACY: [string, string][] = [
  [
    'Qué datos guardamos',
    'Si creás una cuenta: tu nombre, correo electrónico, ciudad y una contraseña cifrada de forma irreversible. También tu inventario de alimentos, las miniaturas de las fotos que guardás y tus métricas de impacto. Sin cuenta, esos datos quedan solo en tu navegador.',
  ],
  [
    'Fotos y ubicación',
    'La foto que escaneás se envía al servidor solo para analizarla y, si el análisis con IA está activo, a Google Gemini. No guardamos la foto completa. Tu ubicación se usa únicamente para consultar el clima local (Open-Meteo) y no se almacena en el servidor.',
  ],
  [
    'Para qué los usamos',
    'Para estimar la conservación de tus alimentos, mantener tu inventario entre dispositivos y calcular tu impacto. No vendemos tus datos ni los usamos para publicidad.',
  ],
  [
    'Cookies',
    'Usamos una única cookie de sesión, necesaria para mantenerte conectado. No usamos cookies de seguimiento.',
  ],
  [
    'Tus derechos',
    'Según la Ley 25.326 de Protección de Datos Personales podés acceder, rectificar y suprimir tus datos. Podés editar tu perfil y eliminar tu cuenta con todos sus datos desde "Mi cuenta". La Agencia de Acceso a la Información Pública es el órgano de control de la ley.',
  ],
];

const TERMS: [string, string][] = [
  [
    'Qué es CUIDAR',
    'CUIDAR es una herramienta que estima la vida útil de frutas y verduras y sugiere cómo conservarlas para reducir el desperdicio.',
  ],
  [
    'Las estimaciones son orientativas',
    'Los resultados son predicciones basadas en modelos y en los datos que cargás. No reemplazan tu propio criterio ni una evaluación sanitaria: ante olor, color o textura anormales, no consumas el alimento. CUIDAR no garantiza la inocuidad de ningún alimento.',
  ],
  [
    'Tu cuenta',
    'Sos responsable de mantener tu contraseña en reserva y de la veracidad de los datos que cargás. Podemos suspender cuentas que hagan un uso abusivo del servicio.',
  ],
  [
    'Propiedad intelectual',
    'El software, el diseño y la marca CUIDAR pertenecen a Luis Emanuel Leon Arancibia. Todos los derechos reservados.',
  ],
  [
    'Cambios',
    'Podemos actualizar estos términos y la política de privacidad. La versión vigente es siempre la publicada en la app.',
  ],
];

export const LegalModal: React.FC<{ onClose: () => void }> = ({ onClose }) => {
  const [tab, setTab] = useState<'privacidad' | 'terminos'>('privacidad');
  const sections = tab === 'privacidad' ? PRIVACY : TERMS;

  return (
    <div
      className="fixed inset-0 z-[60] flex items-center justify-center bg-black/80 backdrop-blur-md p-4"
      onClick={(e) => {
        e.stopPropagation();
        onClose();
      }}
    >
      <div
        role="dialog"
        aria-label="Privacidad y términos"
        className="w-full max-w-lg max-h-[85vh] overflow-y-auto rounded-3xl border border-[#6FBF94]/25 bg-[#0A0A0A] p-6 sm:p-8 shadow-2xl relative"
        onClick={(e) => e.stopPropagation()}
      >
        <button
          type="button"
          onClick={onClose}
          aria-label="Cerrar"
          className="absolute top-5 right-5 w-9 h-9 rounded-xl border border-[#1C1F1E] bg-[#1C1F1E]/30 flex items-center justify-center text-[#A0AAA4] hover:text-[#F8F8F3] transition-colors cursor-pointer"
        >
          <X className="w-4 h-4" />
        </button>

        <div className="flex gap-2 pb-4 pr-12">
          {(
            [
              ['privacidad', 'Privacidad'],
              ['terminos', 'Términos'],
            ] as const
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              onClick={() => setTab(id)}
              className={`min-h-[36px] px-4 rounded-xl text-xs font-semibold cursor-pointer transition-colors ${
                tab === id
                  ? 'bg-[#6FBF94] text-[#0A0A0A]'
                  : 'border border-[#1C1F1E] text-[#A0AAA4] hover:text-[#F8F8F3]'
              }`}
            >
              {label}
            </button>
          ))}
        </div>

        <div className="space-y-4">
          {sections.map(([title, body]) => (
            <section key={title} className="space-y-1">
              <h3 className="font-display text-sm font-semibold text-[#F8F8F3]">{title}</h3>
              <p className="text-xs leading-relaxed text-[#A0AAA4]">{body}</p>
            </section>
          ))}
        </div>
      </div>
    </div>
  );
};

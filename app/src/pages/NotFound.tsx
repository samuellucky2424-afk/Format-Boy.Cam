import { Link } from 'react-router-dom';
import { Button } from '@/components/ui/button';
import { Home, ArrowLeft } from 'lucide-react';

function NotFound() {
  return (
    <div className="min-h-screen flex flex-col items-center justify-center text-center px-4">
      <div className="mb-8">
        <h1 className="text-[150px] font-black text-transparent bg-clip-text bg-gradient-to-b from-fg to-fg/30 leading-none mb-4">
          404
        </h1>
        <div className="w-16 h-1 bg-gradient-to-r from-blue-500 to-purple-500 rounded-full mx-auto mb-6" />
      </div>
      <h2 className="text-2xl font-bold text-fg mb-3">Page Not Found</h2>
      <p className="text-fg-3 mb-8 max-w-md">
        The page you're looking for doesn't exist or has been moved.
      </p>
      <div className="flex flex-col sm:flex-row gap-3">
        <Link to="/dashboard">
          <Button className="h-11 px-6 btn-white font-medium rounded-xl">
            <Home className="w-4 h-4 mr-2" />
            Back to Dashboard
          </Button>
        </Link>
        <Button 
          variant="outline" 
          onClick={() => window.history.back()}
          className="h-11 px-6 border-line/10 text-fg-3 hover:text-fg hover:bg-glass/60 rounded-xl"
        >
          <ArrowLeft className="w-4 h-4 mr-2" />
          Go Back
        </Button>
      </div>
    </div>
  );
}

export default NotFound;
